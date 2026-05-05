import uvicorn
import os
from fastapi import FastAPI, HTTPException, Depends, Header, Request
from fastapi.middleware.httpsredirect import HTTPSRedirectMiddleware
from pydantic import BaseModel
from typing import List, Dict, Any, Optional
from app.services.ocr_service import ocr_service
from app.utils.text_parser import text_parser
from app.services.fraud_detector import fraud_detector
from app.services import geospatial as geospatial_svc
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded

limiter = Limiter(key_func=get_remote_address)

app = FastAPI(title="PropaBridge Fraud & OCR Service")

app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

# Enforce HTTPS in production
if os.getenv("NODE_ENV") == "production":
    app.add_middleware(HTTPSRedirectMiddleware)

async def verify_api_key(x_internal_api_key: str = Header(...)):
    expected_key = os.getenv("INTERNAL_API_KEY")
    if not expected_key or x_internal_api_key != expected_key:
        raise HTTPException(status_code=401, detail="Unauthorized: Invalid Internal API Key")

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

@app.post("/fraud/analyze-document", response_model=DocumentAnalyzeResponse, dependencies=[Depends(verify_api_key)])
@limiter.limit("60/minute")
async def analyze_document(request: DocumentAnalyzeRequest, http_request: Request):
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

@app.post("/fraud/evaluate-listing", response_model=FraudCheckResponse, dependencies=[Depends(verify_api_key)])
@limiter.limit("120/minute")
async def evaluate_listing(request: FraudCheckRequest, http_request: Request):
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

class GeospatialRequest(BaseModel):
    plot_polygon: Dict[str, Any]                # GeoJSON Polygon (WGS84)
    declared_built_up_sqm: Optional[float] = None
    construction_status: Optional[str] = None


@app.post("/geospatial/cross-check", dependencies=[Depends(verify_api_key)])
@limiter.limit("60/minute")
async def geospatial_cross_check(request: GeospatialRequest, http_request: Request):
    """Run U-Net + Sentinel-2 cross-check for one plot. Returns 'unavailable'
    when the model isn't deployed — never fabricates footprints."""
    result = geospatial_svc.run(
        plot_polygon_geojson=request.plot_polygon,
        declared_built_up_sqm=request.declared_built_up_sqm,
        construction_status=request.construction_status,
    )
    return result.to_dict()


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)
