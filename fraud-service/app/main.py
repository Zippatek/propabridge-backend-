from fastapi import FastAPI
from pydantic import BaseModel
from typing import List

app = FastAPI(title="PropaBridge Fraud Service")

class FraudCheckRequest(BaseModel):
    user_id: str
    action_type: str
    metadata: dict = {}

class FraudCheckResponse(BaseModel):
    risk_score: float
    risk_level: str
    flags: List[str]

@app.get("/health")
async def health_check():
    return {
        "status": "UP",
        "service": "fraud-service",
        "version": "1.0.0"
    }

@app.post("/fraud/check", response_model=FraudCheckResponse)
async def check_fraud(request: FraudCheckRequest):
    # Stub response
    return {
        "risk_score": 0.0,
        "risk_level": "low",
        "flags": []
    }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
