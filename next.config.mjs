import workflowNext from "workflow/next"

const { withWorkflow } = workflowNext

/** @type {import('next').NextConfig} */
const nextConfig = {
  typescript: {
    ignoreBuildErrors: false,
  },
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "avatars.githubusercontent.com",
      },
      {
        protocol: "https",
        hostname: "github.com",
      },
      {
        protocol: "https",
        hostname: "api.dicebear.com",
      },
    ],
  },
  serverExternalPackages: [],
  async headers() {
    const scriptSrc = [
      "'self'",
      "'unsafe-inline'",
      "https://vercel.live",
      "https://*.vercel.live",
      "https://va.vercel-scripts.com",
    ]
    const connectSrc = [
      "'self'",
      "https://api.github.com",
      "https://github.com",
      "https://vercel.live",
      "https://*.vercel.live",
      "https://va.vercel-scripts.com",
      "https://vitals.vercel-insights.com",
      "https://*.c15t.dev",
      // Signer migration uploads go straight from the browser to Vercel Blob.
      "https://vercel.com/api/blob/",
    ]

    const csp = [
      "default-src 'self'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      `script-src ${scriptSrc.join(" ")}`,
      `script-src-elem ${scriptSrc.join(" ")}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https:",
      "font-src 'self' data: https://vercel.live https://*.vercel.live",
      `connect-src ${connectSrc.join(" ")}`,
      "frame-src 'self' https://vercel.live https://*.vercel.live",
      "form-action 'self' https://github.com",
    ].join("; ")

    return [
      {
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
    ]
  },
}

export default withWorkflow(nextConfig)
