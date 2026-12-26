from dataclasses import dataclass

from fastapi import HTTPException, Request


@dataclass(frozen=True)
class Caller:
    user_id: str
    tenant_id: str
    role: str


def caller(request: Request) -> Caller:
    """Who is calling. The edge gateway authenticates every request and
    forwards the caller's identity in these headers."""
    user_id = request.headers.get("x-user-id")
    tenant_id = request.headers.get("x-tenant-id")
    role = request.headers.get("x-user-role", "member")
    if not user_id or not tenant_id:
        raise HTTPException(status_code=401, detail="missing identity")
    return Caller(user_id=user_id, tenant_id=tenant_id, role=role)
