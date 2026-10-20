"""Neura AI supervised fine-tuning (SFT) pipeline for Google Colab.

Run this file from Colab after mounting Google Drive.  It is deliberately
inspection-first: `--mode inspect` makes no changes, `--mode pilot` performs
a short run, and a longer run additionally requires `--approve-long-run`.

Example:
    !python /content/sft_colab.py --mode inspect
    !python /content/sft_colab.py --mode pilot --steps 30 --batch-size 2
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import torch
import torch.nn as nn
import torch.nn.functional as F
from tokenizers import Tokenizer
from torch.utils.data import DataLoader, Dataset


IGNORE_INDEX = -100
DEFAULT_ROOT = Path("/content/drive/MyDrive/NeuraAI")


class NeuraTransformer(nn.Module):
    """Architecture intentionally kept identical to model-service/model.py."""

    def __init__(
        self,
        vocab_size: int = 8000,
        embed_dim: int = 256,
        num_heads: int = 8,
        num_layers: int = 6,
        context_length: int = 256,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        self.context_length = context_length
        self.token_embedding = nn.Embedding(vocab_size, embed_dim)
        self.position_embedding = nn.Embedding(context_length, embed_dim)
        layer = nn.TransformerEncoderLayer(
            d_model=embed_dim,
            nhead=num_heads,
            dim_feedforward=4 * embed_dim,
            dropout=dropout,
            batch_first=True,
            norm_first=True,
        )
        self.transformer = nn.TransformerEncoder(
            layer, num_layers=num_layers, enable_nested_tensor=False
        )
        self.final_norm = nn.LayerNorm(embed_dim)
        self.output_head = nn.Linear(embed_dim, vocab_size)

    def forward(self, idx: torch.Tensor) -> torch.Tensor:
        _, sequence_length = idx.shape
        if sequence_length > self.context_length:
            raise ValueError(
                f"Sequence length {sequence_length} exceeds {self.context_length}."
            )
        positions = torch.arange(sequence_length, device=idx.device)
        x = self.token_embedding(idx) + self.position_embedding(positions)
        causal_mask = torch.triu(
            torch.ones(sequence_length, sequence_length, device=idx.device, dtype=torch.bool),
            diagonal=1,
        )
        return self.output_head(self.final_norm(self.transformer(x, mask=causal_mask)))


@dataclass(frozen=True)
class Paths:
    root: Path

    @property
    def checkpoint(self) -> Path:
        return self.root / "checkpoints/combined_v1/neura_combined_step_5000.pt"

    @property
    def tokenizer(self) -> Path:
        return self.root / "tokenizer/final_tokenizer.json"

    @property
    def seed_jsonl(self) -> Path:
        return self.root / "dataset/neura_instruction_seed.jsonl"

    @property
    def prepared_seed(self) -> Path:
        return self.root / "dataset/neura_sft_seed.pt"

    @property
    def output_dir(self) -> Path:
        return self.root / "checkpoints/sft_v1"


def choose_device() -> torch.device:
    return torch.device("cuda" if torch.cuda.is_available() else "cpu")


def require(path: Path) -> None:
    if not path.is_file():
        raise FileNotFoundError(f"Required artifact is missing: {path}")


def load_checkpoint(paths: Paths) -> tuple[dict[str, Any], dict[str, Any]]:
    require(paths.checkpoint)
    checkpoint = torch.load(paths.checkpoint, map_location="cpu", weights_only=False)
    required = {"model_state_dict", "model_config", "step"}
    missing = required.difference(checkpoint)
    if missing:
        raise KeyError(f"Checkpoint lacks required keys: {sorted(missing)}")
    config = checkpoint["model_config"]
    required_config = {
        "vocab_size", "embed_dim", "num_heads", "num_layers", "context_length", "dropout"
    }
    missing_config = required_config.difference(config)
    if missing_config:
        raise KeyError(f"model_config lacks: {sorted(missing_config)}")
    return checkpoint, config


def load_examples(path: Path) -> list[dict[str, str]]:
    require(path)
    examples: list[dict[str, str]] = []
    with path.open(encoding="utf-8") as handle:
        for line_no, line in enumerate(handle, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            if {"instruction", "response"}.issubset(row):
                prompt, response = row["instruction"], row["response"]
            elif "messages" in row and len(row["messages"]) == 2:
                user, assistant = row["messages"]
                if user.get("role") != "user" or assistant.get("role") != "assistant":
                    raise ValueError(f"Line {line_no} has unsupported message roles.")
                prompt, response = user.get("content"), assistant.get("content")
            else:
                raise ValueError(
                    f"Line {line_no} needs instruction/response or one user/assistant message pair."
                )
            if not isinstance(prompt, str) or not prompt.strip() or not isinstance(response, str) or not response.strip():
                raise ValueError(f"Line {line_no} contains an empty or non-text prompt/response.")
            examples.append({"prompt": prompt.strip(), "response": response.strip()})
    if len(examples) < 3:
        raise ValueError("Need at least three valid examples for a train/validation split.")
    return examples


def prompt_text(prompt: str) -> str:
    # This exact format must also be used by inference after SFT.
    return f"User: {prompt}\nAssistant:"


def encode_example(
    example: dict[str, str], tokenizer: Tokenizer, eos_id: int, context_length: int
) -> dict[str, list[int]]:
    prompt_ids = tokenizer.encode(prompt_text(example["prompt"])).ids
    answer_ids = tokenizer.encode(" " + example["response"]).ids + [eos_id]

    # Reserve room for a supervised EOS.  A response longer than the entire
    # context is shortened, but never silently converted into a prompt-only row.
    if len(answer_ids) >= context_length:
        answer_ids = answer_ids[: context_length - 1] + [eos_id]
        prompt_ids = []
    else:
        prompt_budget = context_length - len(answer_ids)
        prompt_ids = prompt_ids[-prompt_budget:] if prompt_budget else []

    input_ids = prompt_ids + answer_ids
    labels = [IGNORE_INDEX] * len(prompt_ids) + answer_ids.copy()
    if len(input_ids) < 2 or not any(label != IGNORE_INDEX for label in labels[1:]):
        raise ValueError("Example has no next-token assistant target after truncation.")
    if len(input_ids) > context_length or input_ids[-1] != eos_id or labels[-1] != eos_id:
        raise AssertionError("Context/EOS construction check failed.")
    return {"input_ids": input_ids, "labels": labels}


def split_examples(examples: list[dict[str, str]], validation_fraction: float, seed: int) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    prompt_keys = [example["prompt"].casefold().strip() for example in examples]
    if len(set(prompt_keys)) != len(prompt_keys):
        raise ValueError("Duplicate prompts found; deduplicate before splitting.")
    ranked = sorted(
        examples,
        key=lambda item: hashlib.sha256(f"{seed}:{item['prompt'].casefold()}".encode()).hexdigest(),
    )
    validation_count = max(1, round(len(ranked) * validation_fraction))
    validation_count = min(validation_count, len(ranked) - 1)
    validation, train = ranked[:validation_count], ranked[validation_count:]
    if {x["prompt"] for x in train}.intersection(x["prompt"] for x in validation):
        raise AssertionError("Train/validation prompt overlap detected.")
    return train, validation


class FeatureDataset(Dataset[dict[str, list[int]]]):
    def __init__(self, features: list[dict[str, list[int]]]) -> None:
        self.features = features

    def __len__(self) -> int:
        return len(self.features)

    def __getitem__(self, index: int) -> dict[str, list[int]]:
        return self.features[index]


def collate(features: list[dict[str, list[int]]], pad_id: int) -> dict[str, torch.Tensor]:
    width = max(len(item["input_ids"]) for item in features)
    inputs, labels = [], []
    for item in features:
        padding = width - len(item["input_ids"])
        inputs.append(item["input_ids"] + [pad_id] * padding)
        labels.append(item["labels"] + [IGNORE_INDEX] * padding)
    return {
        "input_ids": torch.tensor(inputs, dtype=torch.long),
        "labels": torch.tensor(labels, dtype=torch.long),
    }


def causal_loss(logits: torch.Tensor, labels: torch.Tensor) -> torch.Tensor:
    # The token at position t predicts labels[t + 1].  Prompt positions have
    # already been set to -100, so only assistant response tokens affect loss.
    return F.cross_entropy(
        logits[:, :-1, :].reshape(-1, logits.size(-1)),
        labels[:, 1:].reshape(-1),
        ignore_index=IGNORE_INDEX,
    )


@torch.no_grad()
def evaluate(model: nn.Module, loader: DataLoader, device: torch.device) -> float:
    model.eval()
    losses = []
    for batch in loader:
        logits = model(batch["input_ids"].to(device))
        losses.append(causal_loss(logits, batch["labels"].to(device)).item())
    model.train()
    return sum(losses) / len(losses)


def generate(model: nn.Module, tokenizer: Tokenizer, prompt: str, config: dict[str, Any], device: torch.device, eos_id: int, max_new_tokens: int = 80, temperature: float = 0.8, top_k: int = 40) -> str:
    ids = tokenizer.encode(prompt_text(prompt)).ids[-config["context_length"] :]
    generated = torch.tensor([ids], dtype=torch.long, device=device)
    model.eval()
    for _ in range(max_new_tokens):
        logits = model(generated[:, -config["context_length"] :])[0, -1].float() / temperature
        cutoff = torch.topk(logits, min(top_k, logits.numel())).values[-1]
        logits[logits < cutoff] = float("-inf")
        next_id = torch.multinomial(torch.softmax(logits, dim=-1), 1)
        if next_id.item() == eos_id:
            break
        generated = torch.cat([generated, next_id.view(1, 1)], dim=1)
    return tokenizer.decode(generated[0, len(ids) :].tolist()).strip()


HELD_OUT_PROMPTS = {
    "greeting": "Good morning! Can you introduce yourself briefly?",
    "identity": "What is Neura AI designed to help with?",
    "explanation": "Explain why the sky looks blue in simple words.",
    "coding": "Show a short Python function that reverses a string.",
    "general_knowledge": "What is the capital of Japan?",
}


def save_inference_checkpoint(path: Path, model: nn.Module, config: dict[str, Any], step: int, metadata: dict[str, Any]) -> None:
    # app.py requires these three fields and deliberately does not need optimizer state.
    torch.save(
        {"step": step, "model_state_dict": model.state_dict(), "model_config": config, "sft_metadata": metadata},
        path,
    )


def inspect(paths: Paths) -> tuple[dict[str, Any], Tokenizer, list[dict[str, str]], dict[str, Any]]:
    checkpoint, config = load_checkpoint(paths)
    require(paths.tokenizer)
    tokenizer = Tokenizer.from_file(str(paths.tokenizer))
    vocab = tokenizer.get_vocab()
    special = {token: vocab.get(token) for token in ("[PAD]", "[UNK]", "[BOS]", "[EOS]")}
    if any(value is None for value in special.values()):
        raise ValueError(f"Tokenizer special tokens are incomplete: {special}")
    if tokenizer.get_vocab_size() != config["vocab_size"]:
        raise ValueError("Tokenizer vocabulary size does not match checkpoint configuration.")
    examples = load_examples(paths.seed_jsonl)
    with paths.seed_jsonl.open(encoding="utf-8") as handle:
        first_source_row = next(json.loads(line) for line in handle if line.strip())
    prepared_summary: dict[str, Any] = {"exists": paths.prepared_seed.is_file()}
    if paths.prepared_seed.is_file():
        prepared = torch.load(paths.prepared_seed, map_location="cpu", weights_only=True)
        prepared_summary.update(
            {"count": len(prepared), "keys": sorted(prepared[0]) if prepared else [], "first_length": len(prepared[0]["input_ids"]) if prepared else 0}
        )
    report = {
        "checkpoint": str(paths.checkpoint),
        "checkpoint_keys": sorted(checkpoint.keys()),
        "checkpoint_step": checkpoint["step"],
        "model_config": config,
        "state_parameter_count": sum(t.numel() for t in checkpoint["model_state_dict"].values()),
        "tokenizer": {"path": str(paths.tokenizer), "vocab_size": tokenizer.get_vocab_size(), "special_ids": special},
        "seed_examples": len(examples),
        "seed_source_schema": sorted(first_source_row),
        "seed_normalized_schema": sorted(examples[0]),
        "prepared_seed": prepared_summary,
    }
    print(json.dumps(report, indent=2))
    return checkpoint, tokenizer, examples, report


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("inspect", "pilot", "train"), default="inspect")
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    parser.add_argument("--steps", type=int, default=30)
    parser.add_argument("--batch-size", type=int, default=2)
    parser.add_argument("--learning-rate", type=float, default=1e-5)
    parser.add_argument("--grad-clip", type=float, default=1.0)
    parser.add_argument("--eval-interval", type=int, default=10)
    parser.add_argument("--checkpoint-interval", type=int, default=10)
    parser.add_argument("--validation-fraction", type=float, default=0.2)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--approve-long-run", action="store_true")
    args = parser.parse_args()
    if args.mode == "train" and not args.approve_long_run:
        raise SystemExit("Long training is blocked. Review pilot outputs, then add --approve-long-run.")
    if min(args.steps, args.batch_size, args.eval_interval, args.checkpoint_interval) <= 0:
        raise ValueError("steps, batch size, and intervals must be positive.")
    if not 0 < args.validation_fraction < 1:
        raise ValueError("validation_fraction must be between 0 and 1.")

    random.seed(args.seed)
    torch.manual_seed(args.seed)
    paths = Paths(args.root)
    checkpoint, tokenizer, examples, report = inspect(paths)
    if args.mode == "inspect":
        return

    config = checkpoint["model_config"]
    eos_id, pad_id = tokenizer.token_to_id("[EOS]"), tokenizer.token_to_id("[PAD]")
    train_rows, validation_rows = split_examples(examples, args.validation_fraction, args.seed)
    train_features = [encode_example(row, tokenizer, eos_id, config["context_length"]) for row in train_rows]
    validation_features = [encode_example(row, tokenizer, eos_id, config["context_length"]) for row in validation_rows]
    for feature in train_features + validation_features:
        assert len(feature["input_ids"]) == len(feature["labels"]) <= config["context_length"]
        assert feature["input_ids"][-1] == feature["labels"][-1] == eos_id

    train_loader = DataLoader(FeatureDataset(train_features), batch_size=args.batch_size, shuffle=True, collate_fn=lambda x: collate(x, pad_id))
    validation_loader = DataLoader(FeatureDataset(validation_features), batch_size=args.batch_size, shuffle=False, collate_fn=lambda x: collate(x, pad_id))
    device = choose_device()
    base_model = NeuraTransformer(**config).to(device)
    base_model.load_state_dict(checkpoint["model_state_dict"], strict=True)
    model = NeuraTransformer(**config).to(device)
    model.load_state_dict(checkpoint["model_state_dict"], strict=True)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.learning_rate, weight_decay=0.01)

    paths.output_dir.mkdir(parents=True, exist_ok=True)
    run_config = {**vars(args), "root": str(args.root), "device": str(device), "base_checkpoint": str(paths.checkpoint), "train_examples": len(train_features), "validation_examples": len(validation_features)}
    (paths.output_dir / "pilot_config.json").write_text(json.dumps(run_config, indent=2, default=str), encoding="utf-8")
    print("Pilot configuration:\n", json.dumps(run_config, indent=2, default=str))

    initial_validation_loss = evaluate(model, validation_loader, device)
    history = [{"step": 0, "validation_loss": initial_validation_loss}]
    iterator = iter(train_loader)
    for step in range(1, args.steps + 1):
        try:
            batch = next(iterator)
        except StopIteration:
            iterator = iter(train_loader)
            batch = next(iterator)
        model.train()
        optimizer.zero_grad(set_to_none=True)
        logits = model(batch["input_ids"].to(device))
        loss = causal_loss(logits, batch["labels"].to(device))
        if not torch.isfinite(loss):
            raise FloatingPointError(f"Non-finite loss at step {step}")
        loss.backward()
        grad_norm = float(torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip))
        optimizer.step()
        if step == 1 or step % args.eval_interval == 0 or step == args.steps:
            value = {"step": step, "train_loss": loss.item(), "grad_norm": grad_norm, "validation_loss": evaluate(model, validation_loader, device)}
            history.append(value)
            print(value)
        if step % args.checkpoint_interval == 0 or step == args.steps:
            save_inference_checkpoint(paths.output_dir / f"neura_sft_pilot_step_{step:04d}.pt", model, config, step, {"run_config": run_config, "history": history})

    torch.manual_seed(args.seed)
    base_outputs = {name: generate(base_model, tokenizer, prompt, config, device, eos_id) for name, prompt in HELD_OUT_PROMPTS.items()}
    torch.manual_seed(args.seed)
    tuned_outputs = {name: generate(model, tokenizer, prompt, config, device, eos_id) for name, prompt in HELD_OUT_PROMPTS.items()}
    evaluation = {"held_out_prompts": HELD_OUT_PROMPTS, "base_outputs": base_outputs, "fine_tuned_outputs": tuned_outputs, "loss_history": history, "warning": "This seed dataset is tiny. Outputs are a qualitative pilot only, not proof of general conversational ability."}
    (paths.output_dir / "pilot_evaluation.json").write_text(json.dumps(evaluation, indent=2), encoding="utf-8")
    save_inference_checkpoint(paths.output_dir / "neura_sft_v1_weights.pt", model, config, args.steps, {"run_config": run_config, "history": history, "evaluation_file": "pilot_evaluation.json"})
    print(f"Saved pilot artifacts to {paths.output_dir}")


if __name__ == "__main__":
    main()
