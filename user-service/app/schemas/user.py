"""
Pydantic schemas for user management endpoints
"""
from pydantic import BaseModel, EmailStr, Field, validator
from typing import Optional, List, Dict, Any
from datetime import datetime
from enum import Enum


class UserRole(str, Enum):
    """User role enumeration"""
    BUYER = "buyer"
    LANDLORD = "landlord"
    AGENT = "agent"
    ADMIN = "admin"


class KYCStatus(str, Enum):
    """KYC verification status"""
    PENDING = "pending"
    VERIFIED = "verified"
    REJECTED = "rejected"


# ============ REQUEST SCHEMAS ============

class UserRegistrationRequest(BaseModel):
    """User registration request schema"""
    email: EmailStr
    password: str = Field(..., min_length=8, description="Must contain uppercase, lowercase, number, and special character")
    phone: str = Field(..., pattern=r'^\+234[0-9]{10}$')
    role: UserRole = Field(..., description="buyer, landlord, agent")
    first_name: str = Field(..., min_length=1, max_length=100)
    last_name: str = Field(..., min_length=1, max_length=100)
    
    @validator('password')
    def validate_password(cls, v):
        """Validate password strength"""
        if len(v) < 8:
            raise ValueError('Password must be at least 8 characters')
        if not any(c.isupper() for c in v):
            raise ValueError('Password must contain uppercase letter')
        if not any(c.islower() for c in v):
            raise ValueError('Password must contain lowercase letter')
        if not any(c.isdigit() for c in v):
            raise ValueError('Password must contain number')
        if not any(c in '!@#$%^&*()_+-=[]{}|;:,.<>?' for c in v):
            raise ValueError('Password must contain special character')
        return v


class UserLoginRequest(BaseModel):
    """User login request schema"""
    email: EmailStr
    password: str


class KYCSubmissionRequest(BaseModel):
    """KYC document submission request"""
    document_type: str = Field(..., description="national_id, passport, driver_license")
    document_id: str
    document_image_url: str = Field(..., description="URL to uploaded document image in Cloud Storage")


class UserProfileUpdate(BaseModel):
    """User profile update request"""
    first_name: Optional[str] = Field(None, min_length=1, max_length=100)
    last_name: Optional[str] = Field(None, min_length=1, max_length=100)
    bio: Optional[str] = Field(None, max_length=500)
    location: Optional[str] = Field(None, max_length=200)
    profile_picture: Optional[str] = Field(None, description="URL to profile picture")


class UserPreferencesUpdate(BaseModel):
    """User preferences update request"""
    budget: Optional[Dict[str, Optional[int]]] = None
    property_type: Optional[List[str]] = None
    locations: Optional[List[str]] = None
    notifications_enabled: Optional[bool] = None


# ============ RESPONSE SCHEMAS ============

class KYCDocumentResponse(BaseModel):
    """KYC document information in response"""
    type: str
    document_id: str
    verified_at: Optional[datetime] = None
    
    class Config:
        from_attributes = True


class UserPreferencesResponse(BaseModel):
    """User preferences in response"""
    budget: Optional[Dict[str, Optional[int]]] = None
    property_type: Optional[List[str]] = None
    locations: Optional[List[str]] = None
    notifications_enabled: bool = True
    
    class Config:
        from_attributes = True


class UserResponse(BaseModel):
    """Complete user profile response"""
    id: str
    email: str
    phone: str
    role: UserRole
    first_name: str
    last_name: str
    profile_picture: Optional[str] = None
    bio: Optional[str] = None
    location: Optional[str] = None
    kyc_status: KYCStatus
    kyc_document: Optional[KYCDocumentResponse] = None
    preferences: Optional[UserPreferencesResponse] = None
    is_active: bool
    email_verified: bool
    phone_verified: bool
    created_at: datetime
    updated_at: datetime
    
    class Config:
        from_attributes = True


class UserListResponse(BaseModel):
    """Multiple users response (for admin endpoints)"""
    users: List[UserResponse]
    total: int
    limit: int
    offset: int


class UserRegistrationResponse(BaseModel):
    """User registration response"""
    message: str
    user_id: str
    email: str


class UserLoginResponse(BaseModel):
    """User login response with token"""
    token: str
    token_type: str = "bearer"
    expires_in: int
    user: UserResponse


class KYCSubmissionResponse(BaseModel):
    """KYC submission response"""
    kyc_status: KYCStatus
    message: str


class UserPreferencesResponse(BaseModel):
    """User preferences response"""
    budget: Optional[Dict[str, Optional[int]]]
    property_type: Optional[List[str]]
    locations: Optional[List[str]]
    notifications_enabled: bool


# ============ ERROR SCHEMAS ============

class ErrorResponse(BaseModel):
    """Standard error response"""
    code: str
    message: str
    details: Optional[Dict[str, Any]] = None


class ValidationErrorResponse(ErrorResponse):
    """Validation error response"""
    code: str = "VALIDATION_ERROR"


class UnauthorizedErrorResponse(ErrorResponse):
    """Unauthorized error response"""
    code: str = "UNAUTHORIZED"


class ForbiddenErrorResponse(ErrorResponse):
    """Forbidden error response"""
    code: str = "FORBIDDEN"


class NotFoundErrorResponse(ErrorResponse):
    """Not found error response"""
    code: str = "NOT_FOUND"
