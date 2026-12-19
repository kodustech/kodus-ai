from sqlalchemy import Column, DateTime, Integer, Numeric, String, func
from sqlalchemy.orm import declarative_base

Base = declarative_base()


class Order(Base):
    __tablename__ = "orders"
    id = Column(Integer, primary_key=True)
    tenant_id = Column(String, index=True, nullable=False)
    customer_email = Column(String, nullable=False)
    shipping_address = Column(String, nullable=False)
    total = Column(Numeric(12, 2), nullable=False)
    status = Column(String, default="paid")
    created_at = Column(DateTime, server_default=func.now())

    def to_dict(self):
        return {
            "id": self.id,
            "customer_email": self.customer_email,
            "shipping_address": self.shipping_address,
            "total": str(self.total),
            "status": self.status,
        }


class Refund(Base):
    __tablename__ = "refunds"
    id = Column(Integer, primary_key=True)
    order_id = Column(Integer, nullable=False)
    tenant_id = Column(String, nullable=False)
    amount = Column(Numeric(12, 2), nullable=False)
    requested_by = Column(String, nullable=False)
