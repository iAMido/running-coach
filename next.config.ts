import type { NextConfig } from "next";

// Security headers configuration
const securityHeaders = [
  {
    key: 'X-DNS-Prefetch-Control',
    value: 'on'
  },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload'
  },
  {
    key: 'X-Frame-Options',
    value: 'SAMEORIGIN'
  },
  {
    key: 'X-Content-Type-Options',
    value: 'nosniff'
  },
  {
    key: 'Referrer-Policy',
    value: 'strict-origin-when-cross-origin'
  },
  {
    key: 'Permissions-Policy',
    value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()'
  },
  {
    key: 'Content-Security-Policy',
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://accounts.google.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data: blob: https://*.supabase.co https://lh3.googleusercontent.com https://media.licdn.com https://cdn.hailuoai.video",
      "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://openrouter.ai https://www.strava.com https://accounts.google.com",
      "frame-src 'self' https://accounts.google.com",
      "frame-ancestors 'self'",
      // NextAuth's built-in /api/auth/signin page (used by the Claude
      // connector's sign-in) posts a form that redirects to Google; browsers
      // apply form-action to that redirect, so Google must be listed here.
      "form-action 'self' https://accounts.google.com",
      "base-uri 'self'",
      "upgrade-insecure-requests",
    ].join('; ')
  },
];

const nextConfig: NextConfig = {
  // Shipped as-is rather than bundled: pdf-parse loads pdfjs workers and the
  // @napi-rs/canvas native binary at runtime, which bundling dropped — PDF
  // parsing then crashed on Vercel with "DOMMatrix is not defined".
  serverExternalPackages: ['pdf-parse', '@napi-rs/canvas'],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'media.licdn.com',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'cdn.hailuoai.video',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'lh3.googleusercontent.com',
        pathname: '/**',
      },
      {
        // CalTrack project hosts ALL storage after RunCoach consolidation
        // (assets bucket + caltrack meals bucket).
        protocol: 'https',
        hostname: 'tlnqkxwlrewbtufnqiwi.supabase.co',
        pathname: '/storage/v1/object/**',
      },
    ],
  },
  async headers() {
    return [
      {
        // Apply security headers to all routes
        source: '/:path*',
        headers: securityHeaders,
      },
      {
        // Service worker must be served from root with proper headers
        source: '/sw.js',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=0, must-revalidate',
          },
          {
            key: 'Service-Worker-Allowed',
            value: '/',
          },
        ],
      },
      {
        // Manifest should not be cached aggressively
        source: '/manifest.json',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=0, must-revalidate',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
