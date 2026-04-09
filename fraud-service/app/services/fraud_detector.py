from typing import Dict, Any, List
from app.core.database import get_db_connection, release_db_connection

class FraudDetectorService:
    def __init__(self):
        # We assign threshold values for anomaly checking
        self.SUSPICIOUS_PRICE_MAX_DEVIATION = 0.5 # 50% deviation

    def evaluate_listing(self, user_id: str, listing_data: Dict[str, Any]) -> Dict[str, Any]:
        """
        evaluates a new listing against the PostgreSQL database
        to determine if it's fraudulent (duplicate titles, price anomalies, mismatched ownership).
        """
        conn = None
        flags = []
        score = 0.0

        try:
            conn = get_db_connection()
            cursor = conn.cursor()

            title = listing_data.get("title", "")
            description = listing_data.get("description", "")
            price = listing_data.get("price", 0)

            # --- 1. Duplicate Listing Check (Basic SQL Matching) ---
            # We look for a listing with the exact title or highly similar description
            # from a DIFFERENT owner to flag stolen listings or duplicates.
            cursor.execute("""
                SELECT id, owner_id, title 
                FROM listings 
                WHERE (title ILIKE %s OR description ILIKE %s) 
                AND owner_id::text != %s
            """, (title, f"%{description[:30]}%", user_id))
            
            duplicates = cursor.fetchall()
            if duplicates:
                flags.append("duplicate_content_found")
                score += 40.0
            
            # --- 2. Multiple Rapid Uploads Check ---
            # Flag if the user has uploaded more than 5 properties in the last 24 hours
            cursor.execute("""
                SELECT COUNT(*) 
                FROM listings 
                WHERE owner_id::text = %s AND created_at >= NOW() - INTERVAL '24 HOURS'
            """, (user_id,))
            
            recent_uploads = cursor.fetchone()[0]
            if recent_uploads > 5:
                flags.append("high_upload_frequency")
                score += 20.0

            # --- 3. Price Anomaly Check ---
            # Basic check against properties with the same property_type in the DB
            property_type = listing_data.get("property_type", "residential")
            cursor.execute("""
                SELECT AVG(price) 
                FROM listings 
                WHERE property_type = %s
            """, (property_type,))
            
            avg_result = cursor.fetchone()
            if avg_result and avg_result[0]:
                avg_price = float(avg_result[0])
                if price and avg_price > 0:
                    deviation = abs(price - avg_price) / avg_price
                    if deviation > self.SUSPICIOUS_PRICE_MAX_DEVIATION:
                        flags.append("price_anomaly_detected")
                        score += 15.0

            cursor.close()

        except Exception as e:
            print(f"Database lookup failed during fraud evaluation: {e}")
            flags.append("fraud_pipeline_db_error")
        finally:
            release_db_connection(conn)

        # Cap the score at 100.0
        score = min(score, 100.0)
        risk_level = "low"
        if score > 30:
            risk_level = "medium"
        if score > 60:
            risk_level = "high"

        return {
            "fraud_score": score,
            "risk_level": risk_level,
            "flags": flags
        }

fraud_detector = FraudDetectorService()
