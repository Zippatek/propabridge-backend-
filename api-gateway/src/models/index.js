const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const User = sequelize.define('User', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    email: { type: DataTypes.STRING, unique: true, allowNull: false },
    firebase_uid: { type: DataTypes.STRING, unique: true, allowNull: false },
    role: { type: DataTypes.ENUM('admin', 'agent', 'seeker', 'provider'), defaultValue: 'seeker' }
});

const Listing = sequelize.define('Listing', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    title: { type: DataTypes.STRING, allowNull: false },
    description: { type: DataTypes.TEXT },
    price: { type: DataTypes.DECIMAL(10, 2) },
    status: { type: DataTypes.STRING, defaultValue: 'active' }
});

const Lead = sequelize.define('Lead', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    status: { type: DataTypes.STRING, defaultValue: 'new' }
});

const Document = sequelize.define('Document', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    type: { type: DataTypes.STRING },
    url: { type: DataTypes.STRING },
    verified: { type: DataTypes.BOOLEAN, defaultValue: false }
});

const Alert = sequelize.define('Alert', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    message: { type: DataTypes.STRING },
    type: { type: DataTypes.STRING },
    read: { type: DataTypes.BOOLEAN, defaultValue: false }
});

const FraudLog = sequelize.define('FraudLog', {
    risk_score: { type: DataTypes.FLOAT },
    risk_level: { type: DataTypes.STRING },
    details: { type: DataTypes.JSONB }
});

const AuditLog = sequelize.define('AuditLog', {
    action: { type: DataTypes.STRING },
    entity_type: { type: DataTypes.STRING },
    entity_id: { type: DataTypes.UUID },
    actor_id: { type: DataTypes.UUID }
});

// Relationships
User.hasMany(Listing);
Listing.belongsTo(User);

User.hasMany(Lead);
Lead.belongsTo(User);

User.hasMany(Document);
Document.belongsTo(User);

module.exports = { User, Listing, Lead, Document, Alert, FraudLog, AuditLog };
