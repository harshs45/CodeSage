"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = __importDefault(require("express"));
const dotenv_1 = __importDefault(require("dotenv"));
const crypto_1 = __importDefault(require("crypto"));
dotenv_1.default.config();
const app = (0, express_1.default)();
const PORT = process.env.PORT || 3000;
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET || '';
app.use(express_1.default.json());
app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
});
app.post('/webhook/github', (req, res) => {
    const signature = req.headers['x-hub-signature-256'];
    if (!signature || typeof signature !== 'string') {
        return res.status(401).json({ error: 'Missing signature' });
    }
    const payload = JSON.stringify(req.body);
    const expectedSignature = 'sha256=' +
        crypto_1.default
            .createHmac('sha256', WEBHOOK_SECRET)
            .update(payload)
            .digest('hex');
    const isValid = crypto_1.default.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));
    if (!isValid) {
        return res.status(401).json({ error: 'Invalid signature' });
    }
    console.log('GitHub webhook received');
    console.log('Event:', req.headers['x-github-event']);
    res.status(200).json({ received: true });
});
app.listen(PORT, () => {
    console.log(`Server listening on port ${PORT}`);
});
//# sourceMappingURL=server.js.map