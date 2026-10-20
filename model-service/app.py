
import os
from pathlib import Path

import torch
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
from tokenizers import Tokenizer

from model import NeuraTransformer


BASE_DIR = Path(__file__).resolve().parent
MODEL_DIR = BASE_DIR / "models"
# Keep the original export as the safe default.  Set NEURA_CHECKPOINT_PATH to
# a separately exported SFT checkpoint after a verified fine-tuning run; this
# prevents accidental replacement of the base model.
CHECKPOINT_PATH = Path(
    os.environ.get("NEURA_CHECKPOINT_PATH", MODEL_DIR / "neura_inference.pt")
)
TOKENIZER_PATH = MODEL_DIR / "final_tokenizer.json"

DEVICE = torch.device(
    "mps" if torch.backends.mps.is_available() else "cpu"
)

app = FastAPI(title="Neura AI Local Model Service")


checkpoint = torch.load(
    CHECKPOINT_PATH,
    map_location="cpu",
    weights_only=True,
)

config = checkpoint["model_config"]

model = NeuraTransformer(
    vocab_size=config["vocab_size"],
    embed_dim=config["embed_dim"],
    num_heads=config["num_heads"],
    num_layers=config["num_layers"],
    context_length=config["context_length"],
    dropout=config["dropout"],
)

model.load_state_dict(checkpoint["model_state_dict"], strict=True)
model.to(DEVICE)
model.eval()

tokenizer = Tokenizer.from_file(str(TOKENIZER_PATH))

special_tokens = tokenizer.get_vocab()
EOS_ID = special_tokens.get("[EOS]", 3)

print(
    f"Neura AI loaded | step={checkpoint['step']} | device={DEVICE} | "
    f"checkpoint={CHECKPOINT_PATH.name}"
)


def format_chat_prompt(message: str) -> str:
    """Use the same format that the SFT dataset teaches the model."""
    return f"User: {message.strip()}\nAssistant:"


class GenerateRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    max_new_tokens: int = Field(default=80, ge=1, le=150)
    temperature: float = Field(default=0.8, gt=0, le=2.0)
    top_k: int = Field(default=40, ge=1, le=200)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": "Neura AI",
        "training_step": checkpoint["step"],
        "device": str(DEVICE),
        "parameters": sum(p.numel() for p in model.parameters()),
        "checkpoint": CHECKPOINT_PATH.name,
    }


@app.post("/generate")
def generate(request: GenerateRequest):
    message = request.message.strip()

    if not message:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    try:
        # A decoder-only pretrained model will otherwise treat a user message
        # as the beginning of arbitrary prose.  SFT examples use this exact
        # chat framing, so inference must use it too.
        prompt = format_chat_prompt(message)
        input_ids = tokenizer.encode(prompt).ids

        if not input_ids:
            raise HTTPException(status_code=400, detail="No tokens found.")

        context_length = config["context_length"]
        input_ids = input_ids[-context_length:]

        generated = torch.tensor(
            [input_ids],
            dtype=torch.long,
            device=DEVICE,
        )

        with torch.inference_mode():
            for _ in range(request.max_new_tokens):
                context = generated[:, -context_length:]
                logits = model(context)
                next_logits = logits[0, -1, :].float()

                next_logits = next_logits / request.temperature

                k = min(request.top_k, next_logits.numel())
                top_values, _ = torch.topk(next_logits, k)
                next_logits[next_logits < top_values[-1]] = float("-inf")

                probabilities = torch.softmax(next_logits, dim=-1)
                next_token = torch.multinomial(probabilities, num_samples=1)

                if next_token.item() == EOS_ID:
                    break

                generated = torch.cat(
                    [generated, next_token.view(1, 1)],
                    dim=1,
                )

        new_tokens = generated[0, len(input_ids):].tolist()
        reply = tokenizer.decode(new_tokens).strip()

        return {
            "reply": reply,
            "model": "Neura AI",
            "device": str(DEVICE),
            "checkpoint": CHECKPOINT_PATH.name,
        }

    except HTTPException:
        raise
    except Exception as exc:
        print(f"Generation error: {exc}")
        raise HTTPException(
            status_code=500,
            detail="Local model generation failed.",
        )
