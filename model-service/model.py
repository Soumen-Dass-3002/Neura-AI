
import torch
import torch.nn as nn
import torch.nn.functional as F


class NeuraTransformer(nn.Module):
    def __init__(
        self,
        vocab_size=8000,
        embed_dim=256,
        num_heads=8,
        num_layers=6,
        context_length=256,
        dropout=0.1,
    ):
        super().__init__()

        self.context_length = context_length

        self.token_embedding = nn.Embedding(vocab_size, embed_dim)
        self.position_embedding = nn.Embedding(context_length, embed_dim)

        decoder_layer = nn.TransformerEncoderLayer(
            d_model=embed_dim,
            nhead=num_heads,
            dim_feedforward=4 * embed_dim,
            dropout=dropout,
            batch_first=True,
            norm_first=True,
        )

        self.transformer = nn.TransformerEncoder(
            decoder_layer,
            num_layers=num_layers,
            enable_nested_tensor=False,
        )

        self.final_norm = nn.LayerNorm(embed_dim)
        self.output_head = nn.Linear(embed_dim, vocab_size)

    def forward(self, idx):
        _, sequence_length = idx.shape

        if sequence_length > self.context_length:
            raise ValueError(
                f"Sequence length {sequence_length} exceeds "
                f"context length {self.context_length}"
            )

        positions = torch.arange(sequence_length, device=idx.device)

        x = self.token_embedding(idx) + self.position_embedding(positions)

        causal_mask = torch.triu(
            torch.ones(
                sequence_length,
                sequence_length,
                device=idx.device,
                dtype=torch.bool,
            ),
            diagonal=1,
        )

        x = self.transformer(x, mask=causal_mask)
        x = self.final_norm(x)
        return self.output_head(x)
