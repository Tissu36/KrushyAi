import type { Metadata, Viewport } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "KRUSHYAI — Your AI Workspace",
  description: "One focused workspace for writing, reasoning, coding, research and creative work.",
  applicationName: "KRUSHYAI",
  keywords: ["KRUSHYAI", "AI workspace", "AI coding assistant", "AI chat"],
  openGraph: {
    title: "KRUSHYAI — Your AI Workspace",
    description: "Think bigger. Build faster. Work in one focused AI workspace.",
    siteName: "KRUSHYAI",
    type: "website",
  },
};

export const viewport: Viewport = {
  themeColor: "#09070b",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
