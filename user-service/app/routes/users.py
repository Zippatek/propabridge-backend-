"""
User management API endpoints
"""
import logging
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, status, Query
from sqlalchemy.orm import Session
from datetime import timedelta

from app.core.database import get_db
from app.core.security import (
    get_current_user,
    get_current_user_id,
    require_role,
)
from app.core.config import get_settings
from app.schemas.user import (
    UserRegistrationRequest,
    UserRegistrationResponse,
    UserLoginRequest,
    UserLoginResponse,
    UserResponse,
    UserListResponse,
    KYCSubmissionRequest,
    KYCSubmissionResponse,
    UserProfileUpdate,
    UserPreferencesUpdate,
    ErrorResponse,
)
from app.services.user_service import UserService
from app.models.user import UserRole

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/users", tags=["Users"])
auth_router = APIRouter(prefix="/auth", tags=["Authentication"])
settings = get_settings()


# ============ AUTHENTICATION ENDPOINTS ============

@auth_router.post(
    "/register",
    response_model=UserRegistrationResponse,
    status_code=status.HTTP_201_CREATED,
    responses={
        400: {"model": ErrorResponse, "description": "Validation error"},
        409: {"model": ErrorResponse, "description": "Email/phone already exists"},
    }
)
async def register_user(
    registration_data: UserRegistrationRequest,
    db: Session = Depends(get_db)
):
    """
    Register a new user
    
    - **email**: Valid email address
    - **password**: At least 8 characters with uppercase, lowercase, number, special char
    - **phone**: Nigerian phone number (+234...)
    - **role**: buyer, landlord, or agent
    - **first_name**: User's first name
    - **last_name**: User's last name
    """
    try:
        user, token = UserService.register_user(db, registration_data)
        return UserRegistrationResponse(
            message="Registration successful. Please verify your email.",
            user_id=user.id,
            email=user.email,
        )
    except ValueError as e:
        logger.error(f"Registration error: {str(e)}")
        status_code = status.HTTP_409_CONFLICT if "already" in str(e) else status.HTTP_400_BAD_REQUEST
        raise HTTPException(
            status_code=status_code,
            detail=str(e),
        )
    except Exception as e:
        logger.error(f"Unexpected registration error: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Registration failed",
        )


@auth_router.post(
    "/login",
    response_model=UserLoginResponse,
    responses={
        401: {"model": ErrorResponse, "description": "Invalid credentials"},
    }
)
async def login_user(
    login_data: UserLoginRequest,
    db: Session = Depends(get_db)
):
    """
    Login user and get JWT token
    
    - **email**: User email
    - **password**: User password
    
    Returns JWT token for subsequent authenticated requests.
    """
    try:
        user, token = UserService.login_user(db, login_data)
        expires_in = settings.jwt_expiration_hours * 3600
        
        return UserLoginResponse(
            token=token,
            token_type="bearer",
            expires_in=expires_in,
            user=UserResponse.from_orm(user),
        )
    except ValueError as e:
        logger.error(f"Login error: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
        )
    except Exception as e:
        logger.error(f"Unexpected login error: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Login failed",
        )


@auth_router.post(
    "/kyc/submit",
    response_model=KYCSubmissionResponse,
    status_code=status.HTTP_202_ACCEPTED,
    responses={
        400: {"model": ErrorResponse, "description": "Invalid documents"},
        401: {"model": ErrorResponse, "description": "Unauthorized"},
    }
)
async def submit_kyc(
    kyc_data: KYCSubmissionRequest,
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user),
):
    """
    Submit KYC documents for verification
    
    Landlords and agents must complete KYC before listing properties.
    
    - **document_type**: national_id, passport, or driver_license
    - **document_id**: Document ID/number
    - **document_image_url**: URL to uploaded document image
    """
    try:
        user_id = current_user.get("sub")
        user = UserService.submit_kyc(
            db=db,
            user_id=user_id,
            document_type=kyc_data.document_type,
            document_id=kyc_data.document_id,
            document_url=kyc_data.document_image_url,
        )
        
        return KYCSubmissionResponse(
            kyc_status=user.kyc_status.value,
            message="KYC submission received for review. We will verify your documents within 24 hours.",
        )
    except ValueError as e:
        logger.error(f"KYC submission error: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )
    except Exception as e:
        logger.error(f"Unexpected KYC error: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="KYC submission failed",
        )


# ============ USER MANAGEMENT ENDPOINTS ============

@router.get(
    "/{user_id}",
    response_model=UserResponse,
    responses={
        401: {"model": ErrorResponse, "description": "Unauthorized"},
        403: {"model": ErrorResponse, "description": "Forbidden"},
        404: {"model": ErrorResponse, "description": "User not found"},
    }
)
async def get_user(
    user_id: str,
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user),
):
    """
    Get user profile
    
    Users can view their own profile; admins can view any profile.
    """
    current_user_id = current_user.get("sub")
    current_user_role = current_user.get("role")
    
    # Check permissions
    if current_user_id != user_id and current_user_role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to view this user",
        )
    
    try:
        user = UserService.get_user_by_id(db, user_id)
        
        if not user:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="User not found",
            )
        
        return UserResponse.from_orm(user)
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error fetching user: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to fetch user",
        )


@router.patch(
    "/{user_id}",
    response_model=UserResponse,
    responses={
        400: {"model": ErrorResponse, "description": "Invalid input"},
        401: {"model": ErrorResponse, "description": "Unauthorized"},
        403: {"model": ErrorResponse, "description": "Forbidden"},
        404: {"model": ErrorResponse, "description": "User not found"},
    }
)
async def update_user_profile(
    user_id: str,
    profile_data: UserProfileUpdate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user),
):
    """
    Update user profile
    
    Users can only update their own profile.
    """
    current_user_id = current_user.get("sub")
    
    # Check permissions
    if current_user_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot modify other users' profiles",
        )
    
    try:
        user = UserService.update_user_profile(db, user_id, profile_data)
        return UserResponse.from_orm(user)
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except Exception as e:
        logger.error(f"Error updating profile: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to update profile",
        )


@router.get(
    "/{user_id}/preferences",
    response_model=dict,
    responses={
        401: {"model": ErrorResponse, "description": "Unauthorized"},
    }
)
async def get_user_preferences(
    user_id: str,
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user),
):
    """
    Get user preferences
    
    Retrieve user's saved search preferences and notification settings.
    """
    current_user_id = current_user.get("sub")
    
    if current_user_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot view other users' preferences",
        )
    
    try:
        user = UserService.get_user_by_id(db, user_id)
        
        if not user:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="User not found",
            )
        
        return user.preferences or {}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error fetching preferences: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to fetch preferences",
        )


@router.put(
    "/{user_id}/preferences",
    response_model=dict,
    responses={
        401: {"model": ErrorResponse, "description": "Unauthorized"},
        404: {"model": ErrorResponse, "description": "User not found"},
    }
)
async def update_user_preferences(
    user_id: str,
    preferences_data: UserPreferencesUpdate,
    db: Session = Depends(get_db),
    current_user: dict = Depends(get_current_user),
):
    """
    Update user preferences
    
    Update user's search preferences and notification settings.
    """
    current_user_id = current_user.get("sub")
    
    if current_user_id != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot modify other users' preferences",
        )
    
    try:
        user = UserService.update_user_preferences(db, user_id, preferences_data)
        return user.preferences or {}
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except Exception as e:
        logger.error(f"Error updating preferences: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to update preferences",
        )


@router.get(
    "",
    response_model=UserListResponse,
    responses={
        401: {"model": ErrorResponse, "description": "Unauthorized"},
        403: {"model": ErrorResponse, "description": "Admin role required"},
    }
)
async def list_users(
    role: Optional[str] = Query(None, description="Filter by role: buyer, landlord, agent, admin"),
    kyc_status: Optional[str] = Query(None, description="Filter by KYC status: pending, verified, rejected"),
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_role("admin")),
):
    """
    List all users (admin only)
    
    List all users in the system with optional filters.
    """
    try:
        users, total = UserService.list_users(
            db,
            role=role,
            kyc_status=kyc_status,
            limit=limit,
            offset=offset,
        )
        
        return UserListResponse(
            users=[UserResponse.from_orm(user) for user in users],
            total=total,
            limit=limit,
            offset=offset,
        )
    except Exception as e:
        logger.error(f"Error listing users: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to list users",
        )


# Admin KYC Review Endpoint
@router.post(
    "/{user_id}/kyc/review",
    response_model=dict,
    responses={
        401: {"model": ErrorResponse, "description": "Unauthorized"},
        403: {"model": ErrorResponse, "description": "Admin role required"},
        404: {"model": ErrorResponse, "description": "User not found"},
    }
)
async def review_kyc(
    user_id: str,
    review_data: dict,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_role("admin")),
):
    """
    Review user KYC (admin only)
    
    Manually review and approve/reject user KYC verification.
    """
    try:
        approved = review_data.get("approved", False)
        reason = review_data.get("reason", None)
        
        user = UserService.verify_kyc(db, user_id, approved, reason)
        
        return {
            "user_id": user.id,
            "kyc_status": user.kyc_status.value,
            "message": "KYC approved" if approved else "KYC rejected",
        }
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )
    except Exception as e:
        logger.error(f"Error reviewing KYC: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to review KYC",
        )
