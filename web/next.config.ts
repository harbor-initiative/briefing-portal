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
    // Next buffers proxied request bodies before the route's own cap runs. Its
    // default clone limit is 10 MB, below JSON_BODY_LIMIT_BYTES (12 MiB),
    // ASSET_BODY_LIMIT_BYTES (11 MiB) and MAX_MCP_BODY_BYTES (13 MiB), so an
    // over-cap body would arrive truncated and fail as invalid JSON instead of
    // 413. "14mb" (14,680,064 bytes) keeps the framework above all three route
    // caps.
    proxyClientMaxBodySize: "14mb",
  },
};

export default nextConfig;
