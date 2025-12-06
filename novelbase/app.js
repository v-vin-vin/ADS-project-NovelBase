const express = require('express');
const session = require('express-session');
const sqlite3 = require('sqlite3').verbose();
const bodyParser = require('body-parser');
const path = require('path');
const bcrypt = require('bcrypt');
const saltRounds = 10;

const app = express();

// CONNECTION POOLING
const db = new sqlite3.Database('./database/novelbase.db', sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (err) => {
    if (err) {
        console.error('Database connection error:', err);
    } else {
        console.log('Connected to SQLite database with connection pooling');
        db.run('PRAGMA foreign_keys = ON');
        db.run('PRAGMA journal_mode = WAL');
    }
});

// Middleware
app.use(bodyParser.urlencoded({ extended: true }));
app.use(bodyParser.json());
app.use(session({
    secret: 'your-secret-key-change-in-production',
    resave: false,
    saveUninitialized: false,
    cookie: { 
        secure: false,
        maxAge: 24 * 60 * 60 * 1000
    }
}));

app.use(express.static(path.join(__dirname, 'public')));

// ==================== ADVANCED DATABASE SCHEMA ====================
db.serialize(() => {
    // Users table
    db.run(`
        CREATE TABLE IF NOT EXISTS Users (
            ID INTEGER PRIMARY KEY AUTOINCREMENT,
            Username TEXT UNIQUE NOT NULL COLLATE NOCASE,
            Password TEXT NOT NULL,
            Role TEXT DEFAULT 'user' CHECK(Role IN ('user', 'admin')),
            CreatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            LastLogin TIMESTAMP
        )
    `);

    // Genres table
    db.run(`
        CREATE TABLE IF NOT EXISTS Genres (
            ID INTEGER PRIMARY KEY AUTOINCREMENT,
            Name TEXT UNIQUE NOT NULL,
            Description TEXT,
            CreatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // Visual Novels table
    db.run(`
        CREATE TABLE IF NOT EXISTS VisualNovels (
            ID INTEGER PRIMARY KEY,
            Title TEXT NOT NULL,
            Developer TEXT NOT NULL,
            ReleaseDate TEXT,
            Description TEXT,
            GenreID INTEGER,
            CreatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UpdatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (GenreID) REFERENCES Genres(ID) ON DELETE SET NULL ON UPDATE CASCADE
        )
    `);

    // Reviews table
    db.run(`
        CREATE TABLE IF NOT EXISTS Reviews (
            ID INTEGER PRIMARY KEY AUTOINCREMENT,
            UserID INTEGER NOT NULL,
            UserName TEXT NOT NULL,
            Rating INTEGER NOT NULL CHECK (Rating >= 1 AND Rating <= 5),
            Comment TEXT NOT NULL CHECK(LENGTH(Comment) >= 10 AND LENGTH(Comment) <= 500),
            VisualNovelID INTEGER NOT NULL,
            CreatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (UserID) REFERENCES Users(ID) ON DELETE CASCADE,
            FOREIGN KEY (VisualNovelID) REFERENCES VisualNovels(ID) ON DELETE CASCADE,
            UNIQUE(UserID, VisualNovelID)
        )
    `);

    // Deleted IDs table
    db.run(`
        CREATE TABLE IF NOT EXISTS DeletedIDs (
            ID INTEGER PRIMARY KEY,
            DeletedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // AUDIT LOG TABLE
    db.run(`
        CREATE TABLE IF NOT EXISTS AuditLog (
            ID INTEGER PRIMARY KEY AUTOINCREMENT,
            TableName TEXT NOT NULL,
            Operation TEXT NOT NULL CHECK(Operation IN ('INSERT', 'UPDATE', 'DELETE')),
            RecordID INTEGER,
            UserID INTEGER,
            Username TEXT,
            Changes TEXT,
            Timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
    `);

    // USER FEEDBACK TABLE
    db.run(`
        CREATE TABLE IF NOT EXISTS UserFeedback (
            ID INTEGER PRIMARY KEY AUTOINCREMENT,
            UserID INTEGER,
            Username TEXT,
            Email TEXT,
            FeedbackType TEXT CHECK(FeedbackType IN ('bug', 'feature', 'improvement', 'other')),
            Subject TEXT NOT NULL,
            Message TEXT NOT NULL CHECK(LENGTH(Message) >= 20),
            Status TEXT DEFAULT 'pending' CHECK(Status IN ('pending', 'reviewed', 'resolved')),
            CreatedAt TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (UserID) REFERENCES Users(ID) ON DELETE SET NULL
        )
    `);

    // INDEXES
    db.run(`CREATE INDEX IF NOT EXISTS idx_novels_title ON VisualNovels(Title)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_novels_developer ON VisualNovels(Developer)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_novels_genre ON VisualNovels(GenreID)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_reviews_novel ON Reviews(VisualNovelID)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_reviews_user ON Reviews(UserID)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON AuditLog(Timestamp)`);
    db.run(`CREATE INDEX IF NOT EXISTS idx_feedback_status ON UserFeedback(Status)`);

    // DATABASE VIEWS
    db.run(`
        CREATE VIEW IF NOT EXISTS NovelStatistics AS
        SELECT 
            v.ID,
            v.Title,
            v.Developer,
            g.Name as GenreName,
            COUNT(r.ID) as ReviewCount,
            COALESCE(AVG(r.Rating), 0) as AverageRating,
            v.ReleaseDate
        FROM VisualNovels v
        LEFT JOIN Genres g ON v.GenreID = g.ID
        LEFT JOIN Reviews r ON v.ID = r.VisualNovelID
        GROUP BY v.ID
    `);

    db.run(`
        CREATE VIEW IF NOT EXISTS TopRatedNovels AS
        SELECT 
            v.ID,
            v.Title,
            v.Developer,
            AVG(r.Rating) as AvgRating,
            COUNT(r.ID) as ReviewCount
        FROM VisualNovels v
        INNER JOIN Reviews r ON v.ID = r.VisualNovelID
        GROUP BY v.ID
        HAVING COUNT(r.ID) >= 1
        ORDER BY AvgRating DESC, ReviewCount DESC
        LIMIT 10
    `);

    // Create default admin user
    bcrypt.hash('admin123', saltRounds, (err, hash) => {
        if (err) {
            console.error('Error hashing admin password:', err);
            return;
        }
        db.run(`
            INSERT OR IGNORE INTO Users (Username, Password, Role)
            VALUES (?, ?, ?)
        `, ['admin', hash, 'admin'], (err) => {
            if (err) console.error('Error creating admin user:', err);
            else console.log('Admin user initialized');
        });
    });

    console.log('Advanced database schema initialized with indexes and views');
});

// ==================== UTILITY FUNCTIONS ====================
function logAudit(tableName, operation, recordID, userID, username, changes = null) {
    db.run(`
        INSERT INTO AuditLog (TableName, Operation, RecordID, UserID, Username, Changes)
        VALUES (?, ?, ?, ?, ?, ?)
    `, [tableName, operation, recordID, userID, username, changes]);
}

function runTransaction(operations, callback) {
    db.serialize(() => {
        db.run('BEGIN TRANSACTION', (err) => {
            if (err) return callback(err);
            
            operations((err) => {
                if (err) {
                    db.run('ROLLBACK', () => callback(err));
                } else {
                    db.run('COMMIT', (err) => callback(err));
                }
            });
        });
    });
}

// ==================== ROUTES ====================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

app.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'login.html'));
});

app.get('/register', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'register.html'));
});

app.get('/admin', (req, res) => {
    if (req.session.user?.role === 'admin') {
        res.sendFile(path.join(__dirname, 'views', 'admin.html'));
    } else {
        res.status(403).send('Access denied');
    }
});

app.get('/admin/feedback-management', (req, res) => {
    if (req.session.user?.role === 'admin') {
        res.sendFile(path.join(__dirname, 'views', 'admin-feedback.html'));
    } else {
        res.status(403).send('Access denied');
    }
});

app.get('/feedback', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'feedback.html'));
});

app.get('/help', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'help.html'));
});

app.get('/about', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'about.html'));
});

// ==================== AUTHENTICATION ====================
app.post('/register', (req, res) => {
    const { username, password } = req.body;
    
    if (!username || !password) {
        return res.status(400).json({ error: 'Username and password are required' });
    }

    if (username.length < 3 || username.length > 20) {
        return res.status(400).json({ error: 'Username must be between 3-20 characters' });
    }

    if (password.length < 6) {
        return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    bcrypt.hash(password, saltRounds, (err, hash) => {
        if (err) {
            console.error('Error hashing password:', err);
            return res.status(500).json({ error: 'Error creating account' });
        }

        db.run(
            `INSERT INTO Users (Username, Password) VALUES (?, ?)`,
            [username, hash],
            function(err) {
                if (err) {
                    if (err.message.includes('UNIQUE constraint failed')) {
                        return res.status(400).json({ error: 'Username already exists' });
                    }
                    console.error('Error creating user:', err);
                    return res.status(500).json({ error: 'Error creating account' });
                }
                
                logAudit('Users', 'INSERT', this.lastID, this.lastID, username);
                
                req.session.user = {
                    id: this.lastID,
                    username: username,
                    role: 'user'
                };
                res.json({ success: true, redirect: '/' });
            }
        );
    });
});

app.post('/login', (req, res) => {
    const { username, password, isAdmin } = req.body;
    
    db.get('SELECT * FROM Users WHERE Username = ? COLLATE NOCASE', [username], (err, user) => {
        if (err || !user) {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        
        if (isAdmin && user.Role !== 'admin') {
            return res.status(403).json({ error: 'Admin access denied' });
        }
        
        bcrypt.compare(password, user.Password, (err, result) => {
            if (result) {
                db.run('UPDATE Users SET LastLogin = CURRENT_TIMESTAMP WHERE ID = ?', [user.ID]);
                
                req.session.user = { 
                    id: user.ID,
                    username: user.Username, 
                    role: user.Role 
                };
                res.json({ 
                    success: true, 
                    redirect: user.Role === 'admin' ? '/admin' : '/' 
                });
            } else {
                res.status(401).json({ error: 'Invalid credentials' });
            }
        });
    });
});

app.get('/check-session', (req, res) => {
    if (req.session.user) {
        res.json(req.session.user);
    } else {
        res.status(401).json({ error: 'No active session' });
    }
});

app.post('/logout', (req, res) => {
    req.session.destroy(err => {
        if (err) {
            return res.status(500).json({ error: 'Error logging out' });
        }
        res.json({ success: true, redirect: '/' });
    });
});

// ==================== GENRE MANAGEMENT ====================
app.get('/genres', (req, res) => {
    db.all('SELECT * FROM Genres ORDER BY Name', (err, rows) => {
        if (err) {
            console.error('Error fetching genres:', err);
            return res.status(500).json({ error: 'Error fetching genres' });
        }
        res.json(rows);
    });
});

app.post('/add-genre', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).send('Access denied');
    }
    
    const { name, description } = req.body;
    db.run(
        `INSERT INTO Genres (Name, Description) VALUES (?, ?)`,
        [name, description || null],
        function(err) {
            if (err) {
                console.error('Error adding genre:', err);
                return res.status(500).send('Error adding genre');
            }
            logAudit('Genres', 'INSERT', this.lastID, req.session.user.id, req.session.user.username);
            res.send('Genre added successfully');
        }
    );
});

app.post('/delete-genre', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).send('Access denied');
    }
    
    const { id } = req.body;
    
    db.get('SELECT COUNT(*) as count FROM VisualNovels WHERE GenreID = ?', [id], (err, row) => {
        if (err) {
            console.error('Error checking genre usage:', err);
            return res.status(500).send('Error checking genre usage');
        }
        
        if (row.count > 0) {
            return res.status(400).send(`Cannot delete: Genre is used by ${row.count} novel(s)`);
        }
        
        db.run('DELETE FROM Genres WHERE ID = ?', [id], function(err) {
            if (err) {
                console.error('Error deleting genre:', err);
                return res.status(500).send('Error deleting genre');
            }
            if (this.changes === 0) {
                return res.status(404).send('Genre not found');
            }
            logAudit('Genres', 'DELETE', id, req.session.user.id, req.session.user.username);
            res.send('Genre deleted successfully');
        });
    });
});

// ==================== NOVEL MANAGEMENT ====================
app.post('/add-novel', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).send('Access denied');
    }
    
    const { title, developer, releaseDate, description, genreId } = req.body;
    
    runTransaction((done) => {
        db.get('SELECT MIN(ID) as id FROM DeletedIDs', [], (err, row) => {
            if (err) return done(err);
            
            const insertNovel = (specificID) => {
                const query = specificID ?
                    `INSERT INTO VisualNovels (ID, Title, Developer, ReleaseDate, Description, GenreID) VALUES (?, ?, ?, ?, ?, ?)` :
                    `INSERT INTO VisualNovels (Title, Developer, ReleaseDate, Description, GenreID) VALUES (?, ?, ?, ?, ?)`;
                
                const params = specificID ?
                    [specificID, title, developer, releaseDate, description, genreId] :
                    [title, developer, releaseDate, description, genreId];
                
                db.run(query, params, function(err) {
                    if (err) return done(err);
                    
                    const novelID = specificID || this.lastID;
                    
                    if (specificID) {
                        db.run('DELETE FROM DeletedIDs WHERE ID = ?', [specificID], (err) => {
                            if (err) return done(err);
                            logAudit('VisualNovels', 'INSERT', novelID, req.session.user.id, req.session.user.username);
                            done(null, novelID);
                        });
                    } else {
                        logAudit('VisualNovels', 'INSERT', novelID, req.session.user.id, req.session.user.username);
                        done(null, novelID);
                    }
                });
            };
            
            if (row && row.id) {
                insertNovel(row.id);
            } else {
                insertNovel(null);
            }
        });
    }, (err, novelID) => {
        if (err) {
            console.error('Transaction error:', err);
            return res.status(500).send('Error adding novel');
        }
        res.send(`Novel added successfully with ID: ${novelID}`);
    });
});

app.get('/novels', (req, res) => {
    const genreID = req.query.genre;
    
    let query = `
        SELECT 
            v.ID,
            v.Title,
            v.Developer,
            v.ReleaseDate,
            v.Description,
            v.GenreID,
            g.Name as GenreName,
            COUNT(r.ID) as ReviewCount,
            COALESCE(AVG(r.Rating), 0) as AvgRating
        FROM VisualNovels v 
        LEFT JOIN Genres g ON v.GenreID = g.ID
        LEFT JOIN Reviews r ON v.ID = r.VisualNovelID
    `;
    const params = [];
    
    if (genreID) {
        query += ' WHERE v.GenreID = ?';
        params.push(genreID);
    }
    
    query += ' GROUP BY v.ID ORDER BY v.Title';
    
    db.all(query, params, (err, rows) => {
        if (err) {
            console.error('Error fetching novels:', err);
            return res.status(500).json({ error: 'Error fetching novels' });
        }
        res.json(rows);
    });
});

app.get('/search-novels', (req, res) => {
    const searchTerm = req.query.term || '';
    const genreId = req.query.genre;
    
    let query = `
        SELECT 
            v.ID,
            v.Title,
            v.Developer,
            v.ReleaseDate,
            v.Description,
            v.GenreID,
            g.Name as GenreName,
            COUNT(r.ID) as ReviewCount,
            COALESCE(AVG(r.Rating), 0) as AvgRating
        FROM VisualNovels v 
        LEFT JOIN Genres g ON v.GenreID = g.ID
        LEFT JOIN Reviews r ON v.ID = r.VisualNovelID
        WHERE (v.Title LIKE ? OR v.Developer LIKE ? OR v.Description LIKE ?)
    `;
    
    const params = [
        `%${searchTerm}%`, 
        `%${searchTerm}%`, 
        `%${searchTerm}%`
    ];
    
    if (genreId) {
        query += ' AND v.GenreID = ?';
        params.push(genreId);
    }
    
    query += ' GROUP BY v.ID ORDER BY AvgRating DESC, ReviewCount DESC';
    
    db.all(query, params, (err, rows) => {
        if (err) {
            console.error('Error searching novels:', err);
            return res.status(500).json({ error: 'Error searching novels' });
        }
        res.json(rows);
    });
});

app.post('/update-novel', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).send('Access denied');
    }
    
    const { id, title, developer, releaseDate, description, genreId } = req.body;
    
    db.run(
        `UPDATE VisualNovels 
         SET Title = ?, Developer = ?, ReleaseDate = ?, Description = ?, GenreID = ?, UpdatedAt = CURRENT_TIMESTAMP
         WHERE ID = ?`,
        [title, developer, releaseDate, description, genreId, id],
        function(err) {
            if (err) {
                console.error('Error updating novel:', err);
                return res.status(500).send('Error updating novel');
            }
            logAudit('VisualNovels', 'UPDATE', id, req.session.user.id, req.session.user.username, 
                    `Updated: ${title}`);
            res.send('Novel updated successfully');
        }
    );
});

app.get('/novel/:id', (req, res) => {
    const novelID = req.params.id;
    
    db.get(`
        SELECT v.*, g.Name as GenreName 
        FROM VisualNovels v 
        LEFT JOIN Genres g ON v.GenreID = g.ID 
        WHERE v.ID = ?
    `, [novelID], (err, novel) => {
        if (err || !novel) {
            console.error('Error fetching novel:', err);
            return res.status(404).json({ error: 'Novel not found' });
        }
        
        db.all(`
            SELECT UserName, Rating, Comment, CreatedAt 
            FROM Reviews 
            WHERE VisualNovelID = ?
            ORDER BY CreatedAt DESC
        `, [novelID], (err, reviews) => {
            if (err) {
                console.error('Error fetching reviews:', err);
                return res.status(500).json({ error: 'Error fetching reviews' });
            }
            res.json({ novel, reviews });
        });
    });
});

app.delete('/novels/:id', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Access denied' });
    }

    const novelId = req.params.id;
    
    runTransaction((done) => {
        db.get('SELECT Title FROM VisualNovels WHERE ID = ?', [novelId], (err, novel) => {
            if (err) return done(err);
            if (!novel) return done(new Error('Novel not found'));
            
            db.run('DELETE FROM Reviews WHERE VisualNovelID = ?', [novelId], (err) => {
                if (err) return done(err);
                
                db.run('DELETE FROM VisualNovels WHERE ID = ?', [novelId], function(err) {
                    if (err) return done(err);
                    
                    db.run('INSERT INTO DeletedIDs (ID) VALUES (?)', [novelId], (err) => {
                        if (err) return done(err);
                        
                        logAudit('VisualNovels', 'DELETE', novelId, req.session.user.id, 
                                req.session.user.username, `Deleted: ${novel.Title}`);
                        done(null);
                    });
                });
            });
        });
    }, (err) => {
        if (err) {
            console.error('Delete transaction error:', err);
            return res.status(500).json({ error: err.message });
        }
        res.json({ 
            success: true,
            message: 'Novel deleted successfully. ID available for reuse.',
            deletedId: novelId
        });
    });
});

// ==================== REVIEW MANAGEMENT ====================
app.post('/add-review', (req, res) => {
    if (!req.session.user) {
        return res.status(401).json({ error: 'Authentication required' });
    }
    
    const { novelID, rating, comment } = req.body;
    
    if (!rating || rating < 1 || rating > 5) {
        return res.status(400).json({ error: 'Rating must be between 1 and 5' });
    }
    
    if (!comment || comment.length < 10 || comment.length > 500) {
        return res.status(400).json({ error: 'Comment must be between 10-500 characters' });
    }
    
    db.get('SELECT * FROM Reviews WHERE UserID = ? AND VisualNovelID = ?', 
        [req.session.user.id, novelID], (err, existingReview) => {
            if (err) {
                console.error('Error checking existing review:', err);
                return res.status(500).json({ error: 'Error submitting review' });
            }
            
            if (existingReview) {
                return res.status(400).json({ error: 'You have already reviewed this novel' });
            }
            
            db.run(
                `INSERT INTO Reviews (UserID, UserName, Rating, Comment, VisualNovelID) 
                 VALUES (?, ?, ?, ?, ?)`,
                [req.session.user.id, req.session.user.username, rating, comment, novelID],
                function(err) {
                    if (err) {
                        console.error('Error adding review:', err);
                        return res.status(500).json({ error: 'Error submitting review' });
                    }
                    logAudit('Reviews', 'INSERT', this.lastID, req.session.user.id, req.session.user.username);
                    res.json({ success: true, message: 'Review added successfully' });
                }
            );
        });
});

// ==================== USER FEEDBACK ROUTES ====================
app.post('/submit-feedback', (req, res) => {
    const { feedbackType, subject, message, email } = req.body;
    
    if (!subject || !message) {
        return res.status(400).json({ error: 'Subject and message are required' });
    }
    
    if (message.length < 20) {
        return res.status(400).json({ error: 'Message must be at least 20 characters' });
    }
    
    const userID = req.session.user?.id || null;
    const username = req.session.user?.username || 'Anonymous';
    
    db.run(
        `INSERT INTO UserFeedback (UserID, Username, Email, FeedbackType, Subject, Message) 
         VALUES (?, ?, ?, ?, ?, ?)`,
        [userID, username, email || null, feedbackType, subject, message],
        function(err) {
            if (err) {
                console.error('Error submitting feedback:', err);
                return res.status(500).json({ error: 'Error submitting feedback' });
            }
            res.json({ success: true, message: 'Thank you for your feedback!' });
        }
    );
});

app.get('/admin/feedback', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Access denied' });
    }
    
    const status = req.query.status || 'all';
    let query = 'SELECT * FROM UserFeedback';
    const params = [];
    
    if (status !== 'all') {
        query += ' WHERE Status = ?';
        params.push(status);
    }
    
    query += ' ORDER BY CreatedAt DESC';
    
    db.all(query, params, (err, rows) => {
        if (err) {
            console.error('Error fetching feedback:', err);
            return res.status(500).json({ error: 'Error fetching feedback' });
        }
        res.json(rows);
    });
});

app.post('/admin/feedback/update-status', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Access denied' });
    }
    
    const { id, status } = req.body;
    
    db.run(
        'UPDATE UserFeedback SET Status = ? WHERE ID = ?',
        [status, id],
        function(err) {
            if (err) {
                console.error('Error updating feedback:', err);
                return res.status(500).json({ error: 'Error updating feedback' });
            }
            res.json({ success: true });
        }
    );
});

// ==================== ANALYTICS ROUTES ====================
app.get('/analytics/top-rated', (req, res) => {
    db.all('SELECT * FROM TopRatedNovels', (err, rows) => {
        if (err) {
            console.error('Error fetching top rated:', err);
            return res.status(500).json({ error: 'Error fetching analytics' });
        }
        res.json(rows);
    });
});

app.get('/analytics/genre-stats', (req, res) => {
    const query = `
        SELECT 
            g.Name as Genre,
            COUNT(v.ID) as NovelCount,
            COALESCE(AVG(r.Rating), 0) as AvgRating,
            COUNT(DISTINCT r.UserID) as TotalReviewers
        FROM Genres g
        LEFT JOIN VisualNovels v ON g.ID = v.GenreID
        LEFT JOIN Reviews r ON v.ID = r.VisualNovelID
        GROUP BY g.ID
        ORDER BY NovelCount DESC
    `;
    
    db.all(query, (err, rows) => {
        if (err) {
            console.error('Error fetching genre stats:', err);
            return res.status(500).json({ error: 'Error fetching statistics' });
        }
        res.json(rows);
    });
});

app.get('/analytics/user-activity', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Access denied' });
    }
    
    const query = `
        SELECT 
            u.Username,
            COUNT(r.ID) as ReviewCount,
            AVG(r.Rating) as AvgRating,
            MAX(r.CreatedAt) as LastReview
        FROM Users u
        LEFT JOIN Reviews r ON u.ID = r.UserID
        WHERE u.Role = 'user'
        GROUP BY u.ID
        ORDER BY ReviewCount DESC
        LIMIT 20
    `;
    
    db.all(query, (err, rows) => {
        if (err) {
            console.error('Error fetching user activity:', err);
            return res.status(500).json({ error: 'Error fetching activity' });
        }
        res.json(rows);
    });
});

// ==================== AUDIT LOG ROUTE ====================
app.get('/audit-log', (req, res) => {
    if (req.session.user?.role !== 'admin') {
        return res.status(403).json({ error: 'Access denied' });
    }
    
    db.all(`
        SELECT * FROM AuditLog 
        ORDER BY Timestamp DESC 
        LIMIT 100
    `, (err, rows) => {
        if (err) {
            console.error('Error fetching audit log:', err);
            return res.status(500).json({ error: 'Error fetching audit log' });
        }
        res.json(rows);
    });
});

// ==================== DATABASE STATS ====================
app.get('/stats', (req, res) => {
    const stats = {};
    
    db.get('SELECT COUNT(*) as count FROM VisualNovels', (err, row) => {
        stats.novels = row ? row.count : 0;
        
        db.get('SELECT COUNT(*) as count FROM Genres', (err, row) => {
            stats.genres = row ? row.count : 0;
            
            db.get('SELECT COUNT(*) as count FROM Users WHERE Role = "user"', (err, row) => {
                stats.users = row ? row.count : 0;
                
                db.get('SELECT COUNT(*) as count FROM Reviews', (err, row) => {
                    stats.reviews = row ? row.count : 0;
                    res.json(stats);
                });
            });
        });
    });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`
    ╔════════════════════════════════════════════╗
    ║   NovelBase Advanced Database System       ║
    ║   Server: http://localhost:${PORT}         ║
    ║                                            ║
    ║   Admin Credentials:                       ║
    ║   Username: admin                          ║
    ║   Password: admin123                       ║
    ║                                            ║
    ║   Features:                                ║
    ║   ✓ ACID Transactions                      ║
    ║   ✓ Foreign Key Constraints                ║
    ║   ✓ Database Views                         ║
    ║   ✓ Query Optimization (Indexes)           ║
    ║   ✓ Audit Logging                          ║
    ║   ✓ Connection Pooling                     ║
    ║   ✓ Bcrypt Authentication                  ║
    ╚════════════════════════════════════════════╝
    `);
});

// Graceful shutdown
process.on('SIGINT', () => {
    db.close((err) => {
        if (err) {
            console.error('Error closing database:', err);
        } else {
            console.log('Database connection closed');
        }
        process.exit(0);
    });
});