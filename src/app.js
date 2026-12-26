import express from "express";
import cors from "cors";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import compression from "compression";
import morgan from "morgan";
import { errorHandler } from "./middlewares/error.middleware.js";
import {env} from "./configs/env.js"
import authRoutes from "./routes/auth.routes.js";
import documentRoutes from "./routes/document.routes.js"
import chatRoutes from "./routes/chat.routes.js";
import { globalLimiter } from "./middlewares/rateLimit.middleware.js";

const app = express();

// Behind Vercel/Render the connection comes from a proxy. This tells Express how
// many proxies to trust, so req.ip is the real user and not the proxy.
app.set("trust proxy", env.TRUST_PROXY_HOPS);

// Security middleware
app.use(helmet());

// Compression middleware
app.use(compression());

// Logger middleware
app.use(morgan("dev"));

const allowedOrigins = env.CORS_ORIGIN.split(",");

// CORS
app.use(cors({
    origin:allowedOrigins,
    credentials:true
}))

// Body parsers
app.use(express.json({limit:"16kb"}))
app.use(express.urlencoded({extended:true,limit:"16kb"}))

// Cookie parser
app.use(cookieParser());

/*
========================
Routes will go here
========================
*/
app.use(globalLimiter);

app.get("/api/v1/health", (req, res) => {
  // TEMPORARY: used once to find TRUST_PROXY_HOPS, then removed.
  // Only runs for /health?proxycheck=1 and hides part of every IP.
  if (req.query.proxycheck === "1") {
    const mask = (ip) => ip.trim().split(/[.:]/).slice(0, 2).join(".") + ".x";
    const forwardedFor = (req.get("x-forwarded-for") || "none").split(",").map(mask);

    console.log("PROXY CHECK", JSON.stringify({
      forwardedFor,
      socket: mask((req.socket.remoteAddress || "").replace("::ffff:", "")),
    }));
  }

  res.status(200).json({
    success: true,
    message: "Documind API is running",
    environment: process.env.NODE_ENV,
    timestamp: new Date().toISOString(),
  });
});

app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/documents",documentRoutes);
app.use("/api/v1/chats",chatRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// Global error handler
app.use(errorHandler);

export {app}