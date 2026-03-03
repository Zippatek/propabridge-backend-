"""
Test suite for user management endpoints
"""
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
import json

from app.main import app
from app.core.database import Base, get_db
from app.models.user import User, UserRole, KYCStatus
from app.core.security import hash_password
from datetime import datetime

# SQLite database for testing
SQLALCHEMY_DATABASE_URL = "sqlite:///./test.db"

engine = create_engine(
    SQLALCHEMY_DATABASE_URL, connect_args={"check_same_thread": False}
)
TestingSessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base.metadata.create_all(bind=engine)


def override_get_db():
    try:
        db = TestingSessionLocal()
        yield db
    finally:
        db.close()


app.dependency_overrides[get_db] = override_get_db

client = TestClient(app)


class TestUserRegistration:
    """Test user registration endpoint"""
    
    def setup_method(self):
        """Clear database before each test"""
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
    
    def test_successful_registration(self):
        """Test successful user registration"""
        response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
        assert response.status_code == 201
        data = response.json()
        assert data["email"] == "buyer@example.com"
        assert "user_id" in data
    
    def test_registration_missing_required_fields(self):
        """Test registration with missing fields"""
        response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                # Missing phone, role, names
            }
        )
        assert response.status_code == 422  # Validation error
    
    def test_registration_weak_password(self):
        """Test registration with weak password"""
        response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "weak",  # Too weak
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
        assert response.status_code == 422  # Validation error
    
    def test_registration_duplicate_email(self):
        """Test registration with duplicate email"""
        # Register first user
        client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
        
        # Try to register with same email
        response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "AnotherPass123!",
                "phone": "+234 802 345 6789",
                "role": "landlord",
                "first_name": "Jane",
                "last_name": "Smith",
            }
        )
        assert response.status_code == 409  # Conflict


class TestUserLogin:
    """Test user login endpoint"""
    
    def setup_method(self):
        """Create test user before each test"""
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
        
        # Register a test user
        client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
    
    def test_successful_login(self):
        """Test successful login"""
        response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
            }
        )
        assert response.status_code == 200
        data = response.json()
        assert "token" in data
        assert data["token_type"] == "bearer"
        assert data["expires_in"] > 0
        assert data["user"]["email"] == "buyer@example.com"
    
    def test_login_invalid_email(self):
        """Test login with non-existent email"""
        response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "nonexistent@example.com",
                "password": "SecurePass123!",
            }
        )
        assert response.status_code == 401
    
    def test_login_invalid_password(self):
        """Test login with incorrect password"""
        response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "buyer@example.com",
                "password": "WrongPassword123!",
            }
        )
        assert response.status_code == 401


class TestUserProfile:
    """Test user profile endpoints"""
    
    def setup_method(self):
        """Setup test user and get token"""
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
        
        # Register and login to get token
        register_response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
        self.user_id = register_response.json()["user_id"]
        
        login_response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
            }
        )
        self.token = login_response.json()["token"]
        self.headers = {"Authorization": f"Bearer {self.token}"}
    
    def test_get_user_profile(self):
        """Test getting user profile"""
        response = client.get(
            f"/api/v1/users/{self.user_id}",
            headers=self.headers
        )
        assert response.status_code == 200
        data = response.json()
        assert data["email"] == "buyer@example.com"
        assert data["first_name"] == "John"
        assert data["role"] == "buyer"
    
    def test_update_user_profile(self):
        """Test updating user profile"""
        response = client.patch(
            f"/api/v1/users/{self.user_id}",
            headers=self.headers,
            json={
                "bio": "I'm looking for properties in Abuja",
                "location": "Abuja, Nigeria",
            }
        )
        assert response.status_code == 200
        data = response.json()
        assert data["bio"] == "I'm looking for properties in Abuja"
        assert data["location"] == "Abuja, Nigeria"
    
    def test_update_profile_unauthorized(self):
        """Test updating another user's profile"""
        # Create another user
        other_register = client.post(
            "/api/v1/auth/register",
            json={
                "email": "other@example.com",
                "password": "SecurePass123!",
                "phone": "+234 802 345 6789",
                "role": "buyer",
                "first_name": "Jane",
                "last_name": "Smith",
            }
        )
        other_user_id = other_register.json()["user_id"]
        
        # Try to update other user's profile
        response = client.patch(
            f"/api/v1/users/{other_user_id}",
            headers=self.headers,
            json={"bio": "Hacker bio"}
        )
        assert response.status_code == 403


class TestUserPreferences:
    """Test user preferences endpoints"""
    
    def setup_method(self):
        """Setup test user and get token"""
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
        
        register_response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
        self.user_id = register_response.json()["user_id"]
        
        login_response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
            }
        )
        self.token = login_response.json()["token"]
        self.headers = {"Authorization": f"Bearer {self.token}"}
    
    def test_update_preferences(self):
        """Test updating user preferences"""
        response = client.put(
            f"/api/v1/users/{self.user_id}/preferences",
            headers=self.headers,
            json={
                "budget": {"min": 500000, "max": 3500000},
                "property_type": ["apartment", "residential"],
                "locations": ["Gwarinpa", "Maitama"],
                "notifications_enabled": True,
            }
        )
        assert response.status_code == 200
        data = response.json()
        assert data["budget"]["min"] == 500000
        assert "apartment" in data["property_type"]
    
    def test_get_preferences(self):
        """Test getting user preferences"""
        # First set preferences
        client.put(
            f"/api/v1/users/{self.user_id}/preferences",
            headers=self.headers,
            json={
                "budget": {"min": 500000, "max": 3500000},
                "property_type": ["apartment"],
                "locations": ["Gwarinpa"],
            }
        )
        
        # Then get preferences
        response = client.get(
            f"/api/v1/users/{self.user_id}/preferences",
            headers=self.headers
        )
        assert response.status_code == 200
        data = response.json()
        assert data["budget"]["min"] == 500000


class TestKYC:
    """Test KYC submission and verification"""
    
    def setup_method(self):
        """Setup test user and get token"""
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
        
        register_response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "landlord@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "landlord",
                "first_name": "John",
                "last_name": "Landlord",
            }
        )
        self.user_id = register_response.json()["user_id"]
        
        login_response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "landlord@example.com",
                "password": "SecurePass123!",
            }
        )
        self.token = login_response.json()["token"]
        self.headers = {"Authorization": f"Bearer {self.token}"}
    
    def test_submit_kyc(self):
        """Test submitting KYC documents"""
        response = client.post(
            "/api/v1/auth/kyc/submit",
            headers=self.headers,
            json={
                "document_type": "national_id",
                "document_id": "12345678",
                "document_image_url": "https://storage.googleapis.com/doc.jpg",
            }
        )
        assert response.status_code == 202
        data = response.json()
        assert data["kyc_status"] == "pending"


class TestAdminEndpoints:
    """Test admin-only endpoints"""
    
    def setup_method(self):
        """Setup admin and regular user"""
        Base.metadata.drop_all(bind=engine)
        Base.metadata.create_all(bind=engine)
        
        # Create admin user directly in DB
        db = TestingSessionLocal()
        admin = User(
            email="admin@example.com",
            phone="+234 801 111 1111",
            firebase_uid="admin-firebase-uid",
            password_hash=hash_password("AdminPass123!"),
            first_name="Admin",
            last_name="User",
            role=UserRole.ADMIN,
            kyc_status=KYCStatus.VERIFIED,
            is_active=True,
        )
        db.add(admin)
        db.commit()
        db.close()
        
        # Create and login regular user
        register_response = client.post(
            "/api/v1/auth/register",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
                "phone": "+234 801 234 5678",
                "role": "buyer",
                "first_name": "John",
                "last_name": "Doe",
            }
        )
        self.user_id = register_response.json()["user_id"]
    
    def test_list_users_admin_only(self):
        """Test that only admins can list users"""
        # Login as regular user
        login_response = client.post(
            "/api/v1/auth/login",
            json={
                "email": "buyer@example.com",
                "password": "SecurePass123!",
            }
        )
        token = login_response.json()["token"]
        headers = {"Authorization": f"Bearer {token}"}
        
        # Try to list users
        response = client.get(
            "/api/v1/users",
            headers=headers
        )
        assert response.status_code == 403  # Forbidden


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
