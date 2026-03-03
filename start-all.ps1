param(
    [switch]$Help
)

if ($Help) {
    Write-Host "Usage: .\start-all.ps1"
    Write-Host "This script starts the API Gateway, Fraud Service, and User Service in separate windows."
    exit
}

$RootDir = (Get-Item .).FullName

Write-Host "Starting PropaBridge Backend Services..." -ForegroundColor Cyan

# Start API Gateway
Write-Host "1. Starting API Gateway (Port 3000)..." -ForegroundColor Green
Start-Process powershell -ArgumentList "-NoExit -Command `"cd '$RootDir\api-gateway'; npm start`""

# Start Fraud Service
Write-Host "2. Starting Fraud Service (Port 8000)..." -ForegroundColor Green
Start-Process powershell -ArgumentList "-NoExit -Command `"cd '$RootDir\fraud-service'; if (Test-Path 'venv\Scripts\activate.ps1') { .\venv\Scripts\activate.ps1 } else { echo 'venv not found, using global python' }; python app/main.py`""

# Start User Service
Write-Host "3. Starting User Service (Port 8001)..." -ForegroundColor Green
Start-Process powershell -ArgumentList "-NoExit -Command `"cd '$RootDir\user-service'; if (Test-Path 'venv\Scripts\activate.ps1') { .\venv\Scripts\activate.ps1 } else { echo 'venv not found, using global python' }; python -m uvicorn app.main:app --reload --host 0.0.0.0 --port 8001`""

Write-Host "All services have been initiated in separate windows!" -ForegroundColor Yellow
Write-Host "API Gateway -> http://localhost:3000"
Write-Host "Fraud Service -> http://localhost:8000"
Write-Host "User Service -> http://localhost:8001"
