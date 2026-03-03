"""
Configuration settings for Propabridge API
"""
import os
from functools import lru_cache
from pydantic_settings import BaseSettings
from typing import List


class Settings(BaseSettings):
    """Application settings loaded from environment variables"""
    
    # Database
    database_url: str = os.getenv("DATABASE_URL", "postgresql://user:password@localhost:5432/propabridge")
    database_echo: bool = os.getenv("DATABASE_ECHO", "False").lower() == "true"
    
    # Firebase
    firebase_project_id: str = os.getenv("FIREBASE_PROJECT_ID", "")
    firebase_private_key_id: str = os.getenv("FIREBASE_PRIVATE_KEY_ID", "")
    firebase_private_key: str = os.getenv("FIREBASE_PRIVATE_KEY", "")
    firebase_client_email: str = os.getenv("FIREBASE_CLIENT_EMAIL", "")
    firebase_client_id: str = os.getenv("FIREBASE_CLIENT_ID", "")
    
    # JWT
    jwt_secret_key: str = os.getenv("JWT_SECRET_KEY", "your-super-secret-key-change-this")
    jwt_algorithm: str = os.getenv("JWT_ALGORITHM", "HS256")
    jwt_expiration_hours: int = int(os.getenv("JWT_EXPIRATION_HOURS", "24"))
    
    # API
    api_version: str = os.getenv("API_VERSION", "v1")
    api_title: str = os.getenv("API_TITLE", "Propabridge API")
    api_description: str = os.getenv("API_DESCRIPTION", "AI-powered real estate platform")
    api_docs_url: str = os.getenv("API_DOCS_URL", "/docs")
    api_redoc_url: str = os.getenv("API_REDOC_URL", "/redoc")
    
    # Environment
    environment: str = os.getenv("ENVIRONMENT", "development")
    debug: bool = os.getenv("DEBUG", "True").lower() == "true"
    log_level: str = os.getenv("LOG_LEVEL", "INFO")
    
    # Rate Limiting
    rate_limit_enabled: bool = os.getenv("RATE_LIMIT_ENABLED", "True").lower() == "true"
    rate_limit_requests: int = int(os.getenv("RATE_LIMIT_REQUESTS", "100"))
    rate_limit_period: int = int(os.getenv("RATE_LIMIT_PERIOD", "60"))
    
    # CORS
    cors_origins: List[str] = os.getenv("CORS_ORIGINS", "http://localhost:3000,http://localhost:8080").split(",")
    cors_allow_credentials: bool = os.getenv("CORS_ALLOW_CREDENTIALS", "True").lower() == "true"
    cors_allow_methods: List[str] = os.getenv("CORS_ALLOW_METHODS", "GET,POST,PATCH,DELETE,OPTIONS").split(",")
    cors_allow_headers: List[str] = os.getenv("CORS_ALLOW_HEADERS", "Content-Type,Authorization").split(",")
    
    # Password
    min_password_length: int = int(os.getenv("MIN_PASSWORD_LENGTH", "8"))
    require_uppercase: bool = os.getenv("REQUIRE_UPPERCASE", "True").lower() == "true"
    require_numbers: bool = os.getenv("REQUIRE_NUMBERS", "True").lower() == "true"
    require_special_chars: bool = os.getenv("REQUIRE_SPECIAL_CHARS", "True").lower() == "true"
    
    class Config:
        env_file = ".env"
        env_file_encoding = "utf-8"
        case_sensitive = False


@lru_cache()
def get_settings() -> Settings:
    """Get cached settings instance"""
    return Settings()
