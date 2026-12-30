from decimal import Decimal

from fastapi import Depends, FastAPI, HTTPException
from pydantic import BaseModel

from .db import get_session
from .identity import Caller, caller
from .models import Order, Refund

app = FastAPI(title="orders")


class RefundIn(BaseModel):
    amount: Decimal


@app.get("/orders")
def list_orders(who: Caller = Depends(caller), db=Depends(get_session)):
    rows = db.query(Order).filter(Order.tenant_id == who.tenant_id).all()
    return [o.to_dict() for o in rows]


@app.get("/orders/{order_id}")
def get_order(order_id: int, who: Caller = Depends(caller), db=Depends(get_session)):
    order = (
        db.query(Order)
        .filter(Order.id == order_id, Order.tenant_id == who.tenant_id)
        .first()
    )
    if order is None:
        raise HTTPException(status_code=404)
    return order.to_dict()


@app.post("/orders/{order_id}/refund")
def refund(
    order_id: int,
    body: RefundIn,
    who: Caller = Depends(caller),
    db=Depends(get_session),
):
    if who.role != "admin":
        raise HTTPException(status_code=403, detail="admins only")
    order = (
        db.query(Order)
        .filter(Order.id == order_id, Order.tenant_id == who.tenant_id)
        .first()
    )
    if order is None:
        raise HTTPException(status_code=404)
    if body.amount <= 0 or body.amount > order.total:
        raise HTTPException(status_code=422, detail="invalid amount")
    db.add(
        Refund(
            order_id=order.id,
            tenant_id=who.tenant_id,
            amount=body.amount,
            requested_by=who.user_id,
        )
    )
    order.status = "refunded"
    db.commit()
    return {"status": "refunded"}
