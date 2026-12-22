import express from "express";

import authRoutes from "../modules/auth/auth.routes.js";
import userRoutes from "../modules/user/user.routes.js";
import tileRoutes from "../modules/tile/tile.route.js";
import healthRoutes from "../modules/health/health.routes.js";
import storageRoutes from "../modules/storage/storage.routes.js";
import dashboardRoutes from "../modules/dashboard/dashboard.routes.js";

const router = express.Router();

const moduleRoutes = [
  {
    path: "/auth",
    route: authRoutes,
  },
  {
    path: "/users",
    route: userRoutes,
  },
  {
    path: "/tiles",
    route: tileRoutes,
  },
  {
    path: "/health",
    route: healthRoutes,
  },
  {
    path: "/storage",
    route: storageRoutes,
  },
  {
    path: "/dashboard",
    route: dashboardRoutes,
  },
];

moduleRoutes.forEach(({ path, route }) => {
  router.use(path, route);
});

router.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "API is healthy",
    timestamp: new Date(),
  });
});

export default router;
