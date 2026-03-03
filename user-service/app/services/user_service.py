"""
User service layer with business logic
"""
import logging
from typing import Optional
from sqlalchemy.orm import Session
from sqlalchemy import or_
from datetime import datetime, timedelta

from app.models.user import User, UserRole, KYCStatus
from app.schemas.user import (
    UserRegistrationRequest,
    UserLoginRequest,
    UserResponse,
    UserProfileUpdate,
    UserPreferencesUpdate,
)
from app.core.security import (
    hash_password,
    verify_password,
    create_access_token,
    create_firebase_user,
)

logger = logging.getLogger(__name__)


class UserService:
    """Service class for user management operations"""
    
    @staticmethod
    def register_user(
        db: Session,
        registration_data: UserRegistrationRequest
    ) -> tuple[User, str]:
        """
        Register a new user
        
        Args:
            db: Database session
            registration_data: User registration data
        
        Returns:
            Tuple of (User object, JWT token)
        
        Raises:
            ValueError: If email or phone already exists
        """
        # Check if email already exists in database
        existing_email = db.query(User).filter(User.email == registration_data.email).first()
        if existing_email:
            logger.warning(f"Registration failed: email already exists {registration_data.email}")
            raise ValueError("Email already registered")
        
        # Check if phone already exists in database
        existing_phone = db.query(User).filter(User.phone == registration_data.phone).first()
        if existing_phone:
            logger.warning(f"Registration failed: phone already exists {registration_data.phone}")
            raise ValueError("Phone number already registered")
        
        # Create user in Firebase
        firebase_uid = create_firebase_user(
            email=registration_data.email,
            password=registration_data.password,
            display_name=f"{registration_data.first_name} {registration_data.last_name}"
        )
        
        # Create user in PostgreSQL
        new_user = User(
            email=registration_data.email,
            phone=registration_data.phone,
            firebase_uid=firebase_uid,
            password_hash=hash_password(registration_data.password),
            first_name=registration_data.first_name,
            last_name=registration_data.last_name,
            role=UserRole(registration_data.role),
            kyc_status=KYCStatus.PENDING,
            is_active=True,
            email_verified=False,
            phone_verified=False,
        )
        
        db.add(new_user)
        db.commit()
        db.refresh(new_user)
        
        # Create JWT token
        token = create_access_token(data={
            "sub": new_user.id,
            "email": new_user.email,
            "role": new_user.role.value,
        })
        
        logger.info(f"User registered successfully: {new_user.email}")
        return new_user, token
    
    
    @staticmethod
    def login_user(
        db: Session,
        login_data: UserLoginRequest
    ) -> tuple[User, str]:
        """
        Authenticate user and generate token
        
        Args:
            db: Database session
            login_data: Login credentials
        
        Returns:
            Tuple of (User object, JWT token)
        
        Raises:
            ValueError: If credentials are invalid
        """
        # Find user by email
        user = db.query(User).filter(User.email == login_data.email).first()
        
        if not user:
            logger.warning(f"Login failed: user not found {login_data.email}")
            raise ValueError("Invalid email or password")
        
        # Check if account is active
        if not user.is_active:
            logger.warning(f"Login failed: account inactive {login_data.email}")
            raise ValueError("Account is inactive")
        
        # Verify password
        if not verify_password(login_data.password, user.password_hash):
            logger.warning(f"Login failed: invalid password {login_data.email}")
            raise ValueError("Invalid email or password")
        
        # Create JWT token
        token = create_access_token(data={
            "sub": user.id,
            "email": user.email,
            "role": user.role.value,
        })
        
        logger.info(f"User logged in successfully: {user.email}")
        return user, token
    
    
    @staticmethod
    def get_user_by_id(db: Session, user_id: str) -> Optional[User]:
        """Get user by ID"""
        return db.query(User).filter(User.id == user_id).first()
    
    
    @staticmethod
    def get_user_by_email(db: Session, email: str) -> Optional[User]:
        """Get user by email"""
        return db.query(User).filter(User.email == email).first()
    
    
    @staticmethod
    def update_user_profile(
        db: Session,
        user_id: str,
        profile_data: UserProfileUpdate
    ) -> User:
        """
        Update user profile information
        
        Args:
            db: Database session
            user_id: User ID
            profile_data: Updated profile data
        
        Returns:
            Updated User object
        
        Raises:
            ValueError: If user not found
        """
        user = UserService.get_user_by_id(db, user_id)
        
        if not user:
            raise ValueError("User not found")
        
        # Update fields if provided
        if profile_data.first_name is not None:
            user.first_name = profile_data.first_name
        
        if profile_data.last_name is not None:
            user.last_name = profile_data.last_name
        
        if profile_data.bio is not None:
            user.bio = profile_data.bio
        
        if profile_data.location is not None:
            user.location = profile_data.location
        
        if profile_data.profile_picture is not None:
            user.profile_picture = profile_data.profile_picture
        
        user.updated_at = datetime.utcnow()
        db.commit()
        db.refresh(user)
        
        logger.info(f"User profile updated: {user.email}")
        return user
    
    
    @staticmethod
    def update_user_preferences(
        db: Session,
        user_id: str,
        preferences_data: UserPreferencesUpdate
    ) -> User:
        """
        Update user preferences
        
        Args:
            db: Database session
            user_id: User ID
            preferences_data: Updated preferences
        
        Returns:
            Updated User object
        
        Raises:
            ValueError: If user not found
        """
        user = UserService.get_user_by_id(db, user_id)
        
        if not user:
            raise ValueError("User not found")
        
        # Initialize preferences if not exists
        if user.preferences is None:
            user.preferences = {}
        
        # Update each preference field if provided
        if preferences_data.budget is not None:
            user.preferences["budget"] = preferences_data.budget
        
        if preferences_data.property_type is not None:
            user.preferences["propertyType"] = preferences_data.property_type
        
        if preferences_data.locations is not None:
            user.preferences["locations"] = preferences_data.locations
        
        if preferences_data.notifications_enabled is not None:
            user.preferences["notificationsEnabled"] = preferences_data.notifications_enabled
        
        user.updated_at = datetime.utcnow()
        db.commit()
        db.refresh(user)
        
        logger.info(f"User preferences updated: {user.email}")
        return user
    
    
    @staticmethod
    def list_users(
        db: Session,
        role: Optional[str] = None,
        kyc_status: Optional[str] = None,
        limit: int = 20,
        offset: int = 0
    ) -> tuple[list[User], int]:
        """
        List all users with optional filters
        
        Args:
            db: Database session
            role: Filter by user role
            kyc_status: Filter by KYC status
            limit: Number of results to return
            offset: Number of results to skip
        
        Returns:
            Tuple of (user list, total count)
        """
        query = db.query(User)
        
        # Apply filters
        if role:
            query = query.filter(User.role == role)
        
        if kyc_status:
            query = query.filter(User.kyc_status == kyc_status)
        
        # Get total count
        total = query.count()
        
        # Apply pagination
        users = query.order_by(User.created_at.desc()).offset(offset).limit(limit).all()
        
        return users, total
    
    
    @staticmethod
    def submit_kyc(
        db: Session,
        user_id: str,
        document_type: str,
        document_id: str,
        document_url: str
    ) -> User:
        """
        Submit KYC documents for verification
        
        Args:
            db: Database session
            user_id: User ID
            document_type: Type of document (national_id, passport, etc.)
            document_id: Document ID/number
            document_url: URL to document image
        
        Returns:
            Updated User object
        
        Raises:
            ValueError: If user not found
        """
        user = UserService.get_user_by_id(db, user_id)
        
        if not user:
            raise ValueError("User not found")
        
        user.kyc_document_type = document_type
        user.kyc_document_id = document_id
        user.kyc_document_url = document_url
        user.kyc_status = KYCStatus.PENDING
        user.updated_at = datetime.utcnow()
        
        db.commit()
        db.refresh(user)
        
        logger.info(f"KYC submitted for user: {user.email}")
        return user
    
    
    @staticmethod
    def verify_kyc(
        db: Session,
        user_id: str,
        approved: bool,
        reason: Optional[str] = None
    ) -> User:
        """
        Verify or reject KYC documents (admin only)
        
        Args:
            db: Database session
            user_id: User ID
            approved: Whether KYC is approved
            reason: Reason for rejection
        
        Returns:
            Updated User object
        
        Raises:
            ValueError: If user not found
        """
        user = UserService.get_user_by_id(db, user_id)
        
        if not user:
            raise ValueError("User not found")
        
        if approved:
            user.kyc_status = KYCStatus.VERIFIED
            user.kyc_verified_at = datetime.utcnow()
            logger.info(f"KYC approved for user: {user.email}")
        else:
            user.kyc_status = KYCStatus.REJECTED
            logger.info(f"KYC rejected for user: {user.email}. Reason: {reason}")
        
        user.updated_at = datetime.utcnow()
        db.commit()
        db.refresh(user)
        
        return user
