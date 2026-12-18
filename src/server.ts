import { createApp } from "./app.js";

const parsedPort = Number(process.env.PORT);
const PORT = Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 3000;
const app = createApp();

app.listen(PORT, () => {
  console.log(`Alcovia tool service listening on http://localhost:${PORT}`);
});
