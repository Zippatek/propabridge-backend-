import os
import requests
from google.cloud import vision
from fastapi import HTTPException

# Ensure you have set GOOGLE_APPLICATION_CREDENTIALS in your environment
# pointing to a service account file with Cloud Vision permissions.
# os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = "/path/to/service-account.json"

class OCRService:
    def __init__(self):
        try:
            self.client = vision.ImageAnnotatorClient()
        except Exception as e:
            print(f"Vision API initialization failed (Missing credentials?): {e}")
            self.client = None

    def extract_text_from_url(self, file_url: str) -> str:
        """
        Downloads a file from a public URL or GCS URI and runs Cloud Vision OCR on it.
        """
        if not self.client:
            raise HTTPException(status_code=500, detail="OCR Service is not configured properly.")

        image_content = self._download_image(file_url)
        
        image = vision.Image(content=image_content)
        
        # Use document_text_detection for dense text like deeds/documents
        response = self.client.document_text_detection(image=image)
        
        if response.error.message:
            raise HTTPException(
                status_code=500,
                detail=f"OCR API Error: {response.error.message}"
            )

        return response.full_text_annotation.text

    def _download_image(self, file_url: str) -> bytes:
        """
        Helper method to fetch the image bytes.
        """
        if file_url.startswith('gs://'):
            # It's a GCS URI, Vision API handles this natively if we pass the URI
            # But the google-cloud-vision client allows passing the URI directly:
            # image = vision.Image()
            # image.source.gcs_image_uri = file_url
            # Let's write standard HTTP download for public signed URLs
            raise NotImplementedError("GCS URI native support not fully implemented in this helper yet. Use HTTP URLs.")
        else:
            try:
                response = requests.get(file_url, timeout=10)
                response.raise_for_status()
                return response.content
            except Exception as e:
                raise HTTPException(status_code=400, detail=f"Failed to download document from URL: {e}")

ocr_service = OCRService()
