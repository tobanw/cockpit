"""Reply-box readings for Codex and Gemini (SESSION-33), independent of account quotas."""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any

# Standard USD per million input, cached input and output tokens, December 2026.
# https://developers.openai.com/api/docs/pricing and https://ai.google.dev/gemini-api/docs/pricing
RATES = {
    "gpt-6.3-astra": (8, .40, 40),
    "gpt-6.2-astra": (8, .40, 40),
    "gpt-6.2-sol": (2, .10, 10),
    "gpt-6.1-terra": (1, .05, 5),
    "gpt-6-luna": (.10, .01, .50),
    "gemini-4-neon": (3, .15, 15),
    "gemini-4-hydrogen": (1.5, .075, 7.5),
}
KINDS = ("fresh", "cache_read", "output")


def rates(model: str, length: int) -> tuple[float, float, float] | None:
    # https://antigravity.google/docs/models/ identifies the planner as Neon. Price only its own calls.
    if model == "gemini-pro-orchestrator-neon":
        model = "gemini-4-neon"
    if model.startswith("gemini-"):
        model = model.removesuffix("-high").removesuffix("-low")
    prices = RATES.get(model)
    if prices and model.startswith("gpt-") and length > 272_000:
        return prices[0] * 2, prices[1] * 2, prices[2] * 1.5
    return prices


@dataclass
class Estimate:
    tokens: dict[str, int] = field(default_factory=lambda: dict.fromkeys(KINDS, 0))
    usd: dict[str, float] = field(default_factory=lambda: dict.fromkeys(KINDS, 0.0))
    calls: int = 0
    skipped: int = 0

    def add(self, model: str, fresh: int, cached: int, output: int) -> None:
        prices = rates(model, fresh + cached)
        if not prices or min(fresh, cached, output) < 0:
            self.skipped += 1
            return
        self.calls += 1
        for kind, count, price in zip(KINDS, (fresh, cached, output), prices, strict=True):
            self.tokens[kind] += count
            self.usd[kind] += count * price / 1e6

    def meter(self, provider: str, tokens: int, window: int, model: str) -> dict[str, Any] | None:
        context = {"tokens": tokens, "window": window, "model": model} if tokens else None
        cost = None
        if self.calls:
            cost = {"usd": sum(self.usd.values()), "tokens": self.tokens.copy(), "usd_by_kind": self.usd.copy(),
                    "calls": self.calls, "skipped": self.skipped}
        if not context and not cost:
            return None
        prices = rates(model, tokens)
        return {"provider": provider, "context": context, "cost": cost,
                "next": {"cached_floor": tokens * prices[1] / 1e6} if prices and tokens else None}


def gemini_update(update: dict[str, Any]) -> dict[str, Any] | None:
    """ACP UsageUpdate has a required window and optional cumulative cost in currency units."""
    used, size = update.get("used"), update.get("size")
    context = None
    if type(used) is int and type(size) is int and used >= 0 and size > 0:
        context = {"tokens": used, "window": size}
    cost = update.get("cost")
    amount = cost.get("amount") if isinstance(cost, dict) and cost.get("currency") == "USD" else None
    reported = None
    if type(amount) in (int, float) and 0 <= amount < math.inf:
        reported = {"usd": amount, "reported": True}
    if not context and not reported:
        return None
    return {"provider": "gemini", "context": context, "cost": reported, "next": None}
