import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Telcor | Shared chat",
  description: "A shared conversation with persistent message history.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="antialiased">
      <body>{children}</body>
    </html>
  );
}
