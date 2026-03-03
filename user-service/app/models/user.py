"""
SQLAlchemy database models for users
"""
from sqlalchemy import Column, String, Integer, Boolean, DateTime, JSON, Enum as SQLEnum, Index
from sqlalchemy.ext.declarative import declarative_base
from datetime import datetime
import enum
import uuid

Base = declarative_base()


class UserRole(str, enum.Enum):
    """User role enumeration"""
    BUYER = "buyer"
    LANDLORD = "landlord"
    AGENT = "agent"
    ADMIN = "admin"


class KYCStatus(str, enum.Enum):
    """KYC verification status"""
    PENDING = "pending"
    VERIFIED = "verified"
    REJECTED = "rejected"


class User(Base):
    """User model for PostgreSQL"""
    __tablename__ = "users"
    
    # Primary key
    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    
    # Authentication
    email = Column(String(255), unique=True, nullable=False, index=True)
    phone = Column(String(20), unique=True, nullable=False, index=True)
    firebase_uid = Column(String(255), unique=True, nullable=False, index=True)
    password_hash = Column(String(255), nullable=False)
    
    # Basic Info
    first_name = Column(String(100), nullable=False)
    last_name = Column(String(100), nullable=False)
    
    # Profile
    profile_picture = Column(String(500), nullable=True)
    bio = Column(String(500), nullable=True)
    location = Column(String(200), nullable=True)
    
    # Role and Status
    role = Column(SQLEnum(UserRole), nullable=False, default=UserRole.BUYER, index=True)
    kyc_status = Column(SQLEnum(KYCStatus), nullable=False, default=KYCStatus.PENDING, index=True)
    
    # KYC Document Information
    kyc_document_type = Column(String(50), nullable=True)  # national_id, passport, driver_license
    kyc_document_id = Column(String(100), nullable=True)
    kyc_document_url = Column(String(500), nullable=True)
    kyc_verified_at = Column(DateTime, nullable=True)
    
    # Preferences (stored as JSON)
    preferences = Column(JSON, nullable=True, default={
        "budget": {"min": None, "max": None},
        "propertyType": [],
        "locations": [],
        "notificationsEnabled": True
    })
    
    # Account Status
    is_active = Column(Boolean, default=True, index=True)
    email_verified = Column(Boolean, default=False)
    phone_verified = Column(Boolean, default=False)
    
    # Timestamps
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False, index=True)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)
    
    # Indexes for common queries
    __table_args__ = (
        Index('idx_user_role_active', 'role', 'is_active'),
        Index('idx_user_kyc_status', 'kyc_status'),
    )
    
    def __repr__(self):
        return f"<User {self.email}>"
