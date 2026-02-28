import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
from typing import List, Dict, Any, Optional
from app.services.ocr_service import ocr_service
from app.utils.text_parser import text_parser
from app.services.fraud_detector import fraud_detector

app = FastAPI(title="PropaBridge Fraud & OCR Service")

class DocumentAnalyzeRequest(BaseModel):
    document_url: str

class DocumentAnalyzeResponse(BaseModel):
    extracted_text: str
    parsed_fields: Dict[str, Any]

class FraudCheckRequest(BaseModel):
    user_id: str
    action_type: str
    metadata: Dict[str, Any] = {}

class FraudCheckResponse(BaseModel):
    fraud_score: float
    risk_level: str
    flags: List[str]

@app.get("/health")
async def health_check():
    return {
        "status": "UP",
        "service": "fraud-service",
        "version": "1.1.0"
    }

@app.post("/fraud/analyze-document", response_model=DocumentAnalyzeResponse)
async def analyze_document(request: DocumentAnalyzeRequest):
    """
    Accepts a standard HTTP URL, downloads the image, and uses Google Cloud Vision 
    to extract text. Then parses the text for Deed/Owner related fields.
    """
    try:
        raw_text = ocr_service.extract_text_from_url(request.document_url)
        parsed_fields = text_parser.extract_fields(raw_text)
        
        return {
            "extracted_text": raw_text,
            "parsed_fields": parsed_fields
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/fraud/evaluate-listing", response_model=FraudCheckResponse)
async def evaluate_listing(request: FraudCheckRequest):
    """
    Evaluates a listing for duplicates, suspicious activity, and mismatched parsed OCR fields.
    `metadata` should contain the listing payload.
    """
    try:
        evaluation = fraud_detector.evaluate_listing(
            user_id=request.user_id,
            listing_data=request.metadata
        )
        return evaluation
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)
