import express, { type NextFunction, type Request, type Response } from "express";
import { resetState } from "./store.js";
import { executeTool, getToolDescriptors } from "./tools/registry.js";

export function createApp() {
  const app = express();
  app.use(express.json());

  // Catch malformed JSON payloads and return the standard error envelope.
  app.use(
    (err: unknown, _req: Request, res: Response, next: NextFunction): void => {
      if (err instanceof SyntaxError) {
        res.status(400).json({
          ok: false,
          error: {
            code: "invalid_request",
            message: "Malformed JSON request body."
          }
        });
        return;
      }
      next(err);
    }
  );

  app.get("/tools", (_req: Request, res: Response) => {
    res.json({ tools: getToolDescriptors() });
  });

  app.post("/tools/:toolName", (req: Request, res: Response) => {
    const toolName = String(req.params.toolName);
    const result = executeTool(toolName, req.body);
    res.json(result);
  });

  app.post("/reset", (_req: Request, res: Response) => {
    resetState();
    res.json({ ok: true, data: { reset: true } });
  });

  return app;
}
