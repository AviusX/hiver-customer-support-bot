import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Pin the workspace root so Turbopack doesn't infer it from an unrelated
  // parent lockfile (this project uses its own bun.lock).
  turbopack: {
    root: import.meta.dirname,
  },
};

export default nextConfig;
