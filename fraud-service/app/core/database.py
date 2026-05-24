import os
import psycopg2
from psycopg2 import pool
from dotenv import load_dotenv

load_dotenv()

# Initialize a connection pool
try:
    db_pool = psycopg2.pool.SimpleConnectionPool(
        1, 10,
        host=os.getenv("DB_HOST"),
        port=os.getenv("DB_PORT", "5432"),
        user=os.getenv("DB_USER"),
        password=os.getenv("DB_PASSWORD"),
        database=os.getenv("DB_NAME"),
        sslmode="require", # equivalent to ssl: { rejectUnauthorized: false }
        connect_timeout=3
    )
except Exception as e:
    print(f"Error connecting to PostgreSQL database: {e}")
    db_pool = None

def get_db_connection():
    if db_pool:
        return db_pool.getconn()
    raise Exception("Database connection pool not found")

def release_db_connection(conn):
    if db_pool and conn:
        db_pool.putconn(conn)
