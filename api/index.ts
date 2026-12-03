// Em ambientes ESM (package.json "type": "module" + Node.js/ESM da Vercel),
// imports relativos exigem a extensão explícita. Sem o ".js" o runtime do Node
// não resolve o arquivo e falha com ERR_MODULE_NOT_FOUND em /var/task/api/index.js
// (ver: /var/task/server.js gerado pelo build da Vercel a partir de server.ts).
import { createApp } from "../server.js";

export default createApp();
