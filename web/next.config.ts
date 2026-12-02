import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  output: "standalone",
  poweredByHeader: false,
  // Content-boundary paths must return the uniform 404, not Next's implicit
  // trailing-slash 308 before the proxy can classify the host.
  skipTrailingSlashRedirect: true,
  serverExternalPackages: ["pg"],
  transpilePackages: ["@brief-portal/ui"],
  experimental: {
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },
};

export default nextConfig;
