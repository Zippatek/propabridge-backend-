import re
from typing import Dict, Any

class DocumentTextParser:
    """
    Utility to parse specific key fields out of raw OCR text extracted by Cloud Vision.
    """
    
    def extract_fields(self, raw_text: str) -> Dict[str, Any]:
        extracted = {
            "owner_name": self._extract_name(raw_text),
            "document_date": self._extract_date(raw_text),
            "address": self._extract_address(raw_text),
            "deed_number": self._extract_deed_number(raw_text)
        }
        return extracted

    def _extract_name(self, text: str) -> str:
        # Looking for 'Owner:', 'Name:', or 'Deed of Assignment between x and y'
        # Simple heuristics for Phase 1
        name_match = re.search(r'(?i)(?:Owner|Name|Mr\.|Mrs\.|Ms\.)[\s:]+([A-Za-z\s]+)', text)
        if name_match:
            return name_match.group(1).strip()
        return None

    def _extract_date(self, text: str) -> str:
        # Match common date formats: dd/mm/yyyy, yyyy-mm-dd
        date_match = re.search(r'\b(\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b', text)
        if date_match:
            return date_match.group(1).strip()
        return None

    def _extract_address(self, text: str) -> str:
        # Looking for "Property situated at" or "Address:"
        address_match = re.search(r'(?i)(?:Address|situated at|located at)[\s:]+([^.]+)', text)
        if address_match:
            return address_match.group(1).strip()
        return None

    def _extract_deed_number(self, text: str) -> str:
        # Match something like "Deed No:" or "Reg No."
        deed_match = re.search(r'(?i)(?:Deed No|Reg No|Document No|Title No)[\.\s:]+([\w\d/-]+)', text)
        if deed_match:
            return deed_match.group(1).strip()
        return None

text_parser = DocumentTextParser()
