import type { Config } from "@react-router/dev/config";

export default {
  ssr: false,
  prerender: ["/diff", "/pr"],
  appDirectory: "src",
  buildDirectory: "../cli/dist/ui",
} satisfies Config;
