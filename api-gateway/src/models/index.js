const { Sequelize, DataTypes } = require('sequelize');

// Create a local SQLite memory connection instead of importing the Mock DB
const sequelize = new Sequelize('sqlite::memory:', { logging: false });

const User = sequelize.define('User', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    email: { type: DataTypes.STRING, unique: true, allowNull: false },
    firebase_uid: { type: DataTypes.STRING, unique: true, allowNull: false },
    role: { type: DataTypes.ENUM('admin', 'agent', 'seeker', 'provider'), defaultValue: 'seeker' }
});

const Listing = sequelize.define('Listing', {
    id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
    title: { type: DataTypes.STRING },
    slug: { type: DataTypes.STRING },
    property_id: { type: DataTypes.STRING, unique: true },
    development: { type: DataTypes.STRING },
    category: { type: DataTypes.STRING },
    status: { type: DataTypes.STRING },
    price: { type: DataTypes.STRING },
    location: { type: DataTypes.STRING },
    neighbourhood: { type: DataTypes.STRING },
    city: { type: DataTypes.STRING },
    bedrooms: { type: DataTypes.STRING },
    bathrooms: { type: DataTypes.STRING },
    size_sqm: { type: DataTypes.STRING },
    plot_sqm: { type: DataTypes.STRING },
    parking: { type: DataTypes.STRING },
    floors: { type: DataTypes.STRING },
    year_built: { type: DataTypes.STRING },
    finishing: { type: DataTypes.STRING },
    bq: { type: DataTypes.STRING },
    balcony: { type: DataTypes.STRING },
    gatehouse: { type: DataTypes.STRING },
    layout: { type: DataTypes.STRING },
    estate_type: { type: DataTypes.STRING },
    estate_features: { type: DataTypes.STRING },
    power: { type: DataTypes.STRING },
    water: { type: DataTypes.STRING },
    payment: { type: DataTypes.STRING },
    zones: { type: DataTypes.STRING },
    total_built: { type: DataTypes.STRING },
    size_range: { type: DataTypes.STRING },
    unit_position: { type: DataTypes.STRING },
    transaction_type: { type: DataTypes.STRING },
    property_type: { type: DataTypes.STRING },
    agent: { type: DataTypes.STRING },
    verified: { type: DataTypes.BOOLEAN, defaultValue: false },
    featured: { type: DataTypes.BOOLEAN, defaultValue: false },
    description: { type: DataTypes.TEXT },
    images: { type: DataTypes.JSONB },
    amenities: { type: DataTypes.JSONB },
    fraud_score: { type: DataTypes.DECIMAL(10, 2) },
    fraud_flags: { type: DataTypes.JSONB },
    views: { type: DataTypes.INTEGER, defaultValue: 0 },
    favorites: { type: DataTypes.INTEGER, defaultValue: 0 },
    match_score: { type: DataTypes.DECIMAL(10, 2) }
}, {
    tableName: 'listings',
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at'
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

module.exports = { sequelize, User, Listing, Lead, Document, Alert, FraudLog, AuditLog };
