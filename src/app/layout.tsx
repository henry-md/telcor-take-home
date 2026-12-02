import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Telcor",
  description: "Chat with persistent message history.",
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
