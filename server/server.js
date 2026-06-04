const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
const mysql = require("mysql2");
require("dotenv").config();

const app = express();
const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

/* ============================================================
   MYSQL CONNECTION
============================================================ */

const db = mysql.createConnection({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME
});

db.connect((err) => {
  if (err) {
    console.log("DB Error:", err.message);
  } else {
    console.log("MySQL Connected");
  }
});

/* ============================================================
   MIDDLEWARE
============================================================ */

app.use(cors());
app.use(express.json());

const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");

app.use(express.static(PUBLIC_DIR));

app.get("/", (_req, res) => {
  res.redirect("/login/loginPage.html");
});

/* ============================================================
   HELPERS
============================================================ */

function hashPassword(password, saltHex) {
  const salt = saltHex || crypto.randomBytes(16).toString("hex");

  const hash = crypto
    .scryptSync(String(password), salt, 64)
    .toString("hex");

  return { salt, hash };
}

function verifyPassword(password, saltHex, hashHex) {
  const { hash } = hashPassword(password, saltHex);

  const a = Buffer.from(hash, "hex");
  const b = Buffer.from(hashHex, "hex");

  if (a.length !== b.length) return false;

  return crypto.timingSafeEqual(a, b);
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    companyName: user.companyName || null,
    empId: user.empId || null,
    createdAt: user.createdAt
  };
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
    String(value || "").trim()
  );
}

const ALLOWED_ROLES = new Set([
  "manager",
  "employee",
  "company"
]);

/* ============================================================
   SOCKET IO
============================================================ */

const connectedEmployees = new Map();
const recentReports = [];

function initialsOf(name) {
  return String(name || "")
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0])
    .join("")
    .toUpperCase()
    .slice(0, 2);
}

function toPublicEmployee(emp) {
  return {
    id: emp.id,
    name: emp.name,
    initials: emp.initials,
    lat: emp.lat,
    lng: emp.lng,
    status: emp.status,
    isGpsOn: !!emp.isGpsOn,
    lastSeen: emp.lastSeen
  };
}

io.on("connection", (socket) => {
  console.log("User Connected:", socket.id);

  socket.on("admin:join", () => {
    socket.emit("admin:snapshot", {
      employees: [...connectedEmployees.values()].map(
        toPublicEmployee
      ),
      recentReports: recentReports.slice(-20).reverse()
    });
  });

  /* ============================================================
     EMPLOYEE STATUS
  ============================================================ */

  socket.on("employee:status", (data) => {
    const {
      id = socket.id,
      name = "Unknown Employee",
      lat,
      lng,
      status = "Active",
      isGpsOn = true
    } = data || {};

    const employee = {
      id,
      socketId: socket.id,
      name,
      initials: initialsOf(name),
      lat: typeof lat === "number" ? lat : null,
      lng: typeof lng === "number" ? lng : null,
      status,
      isGpsOn: !!isGpsOn,
      lastSeen: Date.now()
    };

    connectedEmployees.set(id, employee);

    io.emit(
      "admin:employeeUpdate",
      toPublicEmployee(employee)
    );

    /* SAVE LOCATION TO MYSQL */

    db.query(
      `INSERT INTO locations
      (employeeName, latitude, longitude)
      VALUES (?, ?, ?)`,
      [name, lat, lng],
      (err) => {
        if (err) {
          console.log("Location DB Error:", err.message);
        }
      }
    );
  });

  /* ============================================================
     EMPLOYEE REPORT
  ============================================================ */

  socket.on("employee:report", (data) => {
    const report = {
      employeeId: data?.employeeId || socket.id,
      employeeName:
        data?.employeeName || "Unknown Employee",
      dateTime:
        data?.dateTime || new Date().toISOString(),
      location: data?.location || "N/A",
      product: data?.product || "N/A",
      quantity: Number(data?.quantity || 0),
      sales: Number(data?.sales || 0),
      notes: data?.notes || ""
    };

    recentReports.push(report);

    if (recentReports.length > 200) {
      recentReports.shift();
    }

    io.emit("admin:reportSubmitted", report);

    /* SAVE REPORT TO MYSQL */

    db.query(
      `INSERT INTO reports
      (employeeId, employeeName, location,
       product, quantity, sales, notes, dateTime)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        report.employeeId,
        report.employeeName,
        report.location,
        report.product,
        report.quantity,
        report.sales,
        report.notes,
        report.dateTime
      ],
      (err) => {
        if (err) {
          console.log("Report DB Error:", err.message);
        }
      }
    );
  });

  socket.on("disconnect", () => {
    for (const [empId, emp] of connectedEmployees.entries()) {
      if (emp.socketId === socket.id) {
        connectedEmployees.delete(empId);

        io.emit("admin:employeeOffline", {
          id: empId
        });
      }
    }

    console.log("User Disconnected:", socket.id);
  });
});

/* ============================================================
   AUTH REGISTER
============================================================ */

app.post("/auth/register", (req, res) => {
  const {
    name = "",
    email = "",
    password = "",
    role = "",
    companyName = ""
  } = req.body || {};

  const cleanName = String(name).trim();
  const cleanEmail = String(email)
    .trim()
    .toLowerCase();

  const cleanRole = String(role)
    .trim()
    .toLowerCase();

  const cleanCompany = String(companyName).trim();

  if (!cleanName || cleanName.length < 2) {
    return res.status(400).json({
      error: "Please enter full name"
    });
  }

  if (!isValidEmail(cleanEmail)) {
    return res.status(400).json({
      error: "Invalid email"
    });
  }

  if (!password || password.length < 6) {
    return res.status(400).json({
      error: "Password minimum 6 characters"
    });
  }

  if (!ALLOWED_ROLES.has(cleanRole)) {
    return res.status(400).json({
      error: "Invalid role"
    });
  }

  db.query(
    "SELECT * FROM users WHERE email = ?",
    [cleanEmail],
    (err, result) => {
      if (err) {
        return res.status(500).json({
          error: "Database error"
        });
      }

      if (result.length > 0) {
        return res.status(409).json({
          error: "Email already exists"
        });
      }

      const { salt, hash } = hashPassword(password);

      const newUser = {
        id: crypto.randomUUID(),
        name: cleanName,
        email: cleanEmail,
        passwordSalt: salt,
        passwordHash: hash,
        role: cleanRole,
        companyName:
          cleanRole === "company"
            ? cleanCompany
            : cleanCompany || null,
        empId:
          cleanRole === "employee"
            ? cleanEmail
                .split("@")[0]
                .replace(/[^a-z0-9]/g, "-")
            : null,
        createdAt: new Date()
      };

      db.query(
        `INSERT INTO users
        (id, name, email, passwordSalt,
         passwordHash, role, companyName,
         empId, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newUser.id,
          newUser.name,
          newUser.email,
          newUser.passwordSalt,
          newUser.passwordHash,
          newUser.role,
          newUser.companyName,
          newUser.empId,
          newUser.createdAt
        ],
        (err) => {
          if (err) {
            console.log(err);

            return res.status(500).json({
              error: "Register failed"
            });
          }

          res.status(201).json({
            user: publicUser(newUser)
          });
        }
      );
    }
  );
});

/* ============================================================
   AUTH LOGIN
============================================================ */

app.post("/auth/login", (req, res) => {
  const { email = "", password = "" } =
    req.body || {};

  const cleanEmail = String(email)
    .trim()
    .toLowerCase();

  if (!isValidEmail(cleanEmail) || !password) {
    return res.status(400).json({
      error: "Email and password required"
    });
  }

  db.query(
    "SELECT * FROM users WHERE email = ?",
    [cleanEmail],
    (err, result) => {
      if (err) {
        return res.status(500).json({
          error: "Database error"
        });
      }

      if (result.length === 0) {
        return res.status(401).json({
          error: "Invalid email or password"
        });
      }

      const user = result[0];

if (!user.passwordSalt || !user.passwordHash) {
  return res.status(500).json({
    error: "Password data missing in database"
  });
}

const ok = verifyPassword(
  password,
  user.passwordSalt,
  user.passwordHash
);

if (!ok) {
  return res.status(401).json({
    error: "Invalid email or password"
  });
}
      res.json({
        user: publicUser(user)
      });
    }
  );
});

/* ============================================================
   AUTH ME
============================================================ */

app.get("/auth/me", (req, res) => {
  const email = String(req.query.email || "")
    .trim()
    .toLowerCase();

  db.query(
    "SELECT * FROM users WHERE email = ?",
    [email],
    (err, result) => {
      if (err) {
        return res.status(500).json({
          error: "Database error"
        });
      }

      if (result.length === 0) {
        return res.status(404).json({
          error: "User not found"
        });
      }

      res.json({
        user: publicUser(result[0])
      });
    }
  );
});

/* ============================================================
   GET LOCATIONS
============================================================ */

app.get("/locations", (req, res) => {
  db.query(
    "SELECT * FROM locations ORDER BY time DESC LIMIT 50",
    (err, result) => {
      if (err) {
        return res.status(500).json({
          error: "Failed to fetch locations"
        });
      }

      res.json(result);
    }
  );
});

/* ============================================================
   SERVER START
============================================================ */

const PORT = process.env.PORT || 5000;

server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(
    `Local URL: http://localhost:${PORT}`
  );
});