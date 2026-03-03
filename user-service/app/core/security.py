"""
Authentication and security utilities
"""
import logging
import firebase_admin
from firebase_admin import credentials, auth
from datetime import datetime, timedelta
from typing import Optional
from jose import JWTError, jwt
from passlib.context import CryptContext
from fastapi import HTTPException, status, Depends
from fastapi.security import HTTPBearer, HTTPAuthCredentials
from app.core.config import get_settings

logger = logging.getLogger(__name__)

settings = get_settings()

# Password hashing
pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

# Security scheme
security = HTTPBearer()


# ============ PASSWORD UTILITIES ============

def hash_password(password: str) -> str:
    """Hash a password using bcrypt"""
    return pwd_context.hash(password)


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a password against its hash"""
    return pwd_context.verify(plain_password, hashed_password)


# ============ JWT UTILITIES ============

def create_access_token(
    data: dict,
    expires_delta: Optional[timedelta] = None
) -> str:
    """
    Create a JWT access token
    
    Args:
        data: Dictionary with claims to encode
        expires_delta: Custom expiration time
    
    Returns:
        Encoded JWT token
    """
    to_encode = data.copy()
    
    if expires_delta:
        expire = datetime.utcnow() + expires_delta
    else:
        expire = datetime.utcnow() + timedelta(hours=settings.jwt_expiration_hours)
    
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(
        to_encode,
        settings.jwt_secret_key,
        algorithm=settings.jwt_algorithm
    )
    return encoded_jwt


def verify_token(token: str) -> dict:
    """
    Verify and decode a JWT token
    
    Args:
        token: JWT token to verify
    
    Returns:
        Decoded token payload
    
    Raises:
        HTTPException: If token is invalid or expired
    """
    try:
        payload = jwt.decode(
            token,
            settings.jwt_secret_key,
            algorithms=[settings.jwt_algorithm]
        )
        return payload
    except JWTError as e:
        logger.error(f"Invalid token: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        )


# ============ FIREBASE UTILITIES ============

def init_firebase():
    """Initialize Firebase Admin SDK"""
    try:
        if not firebase_admin._apps:
            firebase_config = {
                "type": "service_account",
                "project_id": settings.firebase_project_id,
                "private_key_id": settings.firebase_private_key_id,
                "private_key": settings.firebase_private_key.replace('\\n', '\n'),
                "client_email": settings.firebase_client_email,
                "client_id": settings.firebase_client_id,
                "auth_uri": settings.firebase_auth_uri,
                "token_uri": settings.firebase_token_uri,
                "auth_provider_x509_cert_url": settings.firebase_auth_provider_x509_cert_url,
                "client_x509_cert_url": settings.firebase_client_x509_cert_url,
            }
            cred = credentials.Certificate(firebase_config)
            firebase_admin.initialize_app(cred)
            logger.info("Firebase initialized successfully")
    except Exception as e:
        logger.error(f"Firebase initialization error: {str(e)}")
        raise


def verify_firebase_token(token: str) -> dict:
    """
    Verify Firebase ID token
    
    Args:
        token: Firebase ID token
    
    Returns:
        Decoded token with user info
    
    Raises:
        HTTPException: If token is invalid
    """
    try:
        decoded_token = auth.verify_id_token(token)
        return decoded_token
    except Exception as e:
        logger.error(f"Firebase token verification failed: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid Firebase token",
            headers={"WWW-Authenticate": "Bearer"},
        )


def create_firebase_user(email: str, password: str, display_name: str) -> str:
    """
    Create user in Firebase Authentication
    
    Args:
        email: User email
        password: User password
        display_name: User display name
    
    Returns:
        Firebase UID
    
    Raises:
        HTTPException: If user creation fails
    """
    try:
        user = auth.create_user(
            email=email,
            password=password,
            display_name=display_name
        )
        logger.info(f"Firebase user created: {user.uid}")
        return user.uid
    except auth.EmailAlreadyExistsError:
        logger.warning(f"Email already exists: {email}")
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Email already registered"
        )
    except Exception as e:
        logger.error(f"Firebase user creation error: {str(e)}")
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="User creation failed"
        )


# ============ DEPENDENCY FUNCTIONS ============

async def get_current_user(credentials: HTTPAuthCredentials = Depends(security)) -> dict:
    """
    Dependency to get current authenticated user
    
    Usage in endpoints:
        @app.get("/endpoint")
        async def endpoint(current_user: dict = Depends(get_current_user)):
            user_id = current_user["sub"]
            ...
    
    Args:
        credentials: HTTP Bearer token from request
    
    Returns:
        Decoded token payload with user info
    
    Raises:
        HTTPException: If authentication fails
    """
    token = credentials.credentials
    return verify_token(token)


async def get_current_user_id(current_user: dict = Depends(get_current_user)) -> str:
    """Get current user ID from token"""
    return current_user.get("sub")


def require_role(*allowed_roles):
    """
    Dependency to require specific user role
    
    Usage in endpoints:
        @app.get("/admin-endpoint")
        async def admin_endpoint(
            current_user: dict = Depends(require_role("admin"))
        ):
            ...
    
    Args:
        allowed_roles: Tuple of allowed roles
    
    Returns:
        Dependency function
    """
    async def role_checker(current_user: dict = Depends(get_current_user)) -> dict:
        user_role = current_user.get("role")
        if user_role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Insufficient permissions. Required roles: {allowed_roles}"
            )
        return current_user
    
    return role_checker
