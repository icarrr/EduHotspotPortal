// Local entry point: `npm run dev`. On Vercel, api/index.js is used instead.
import app from './app.js';

const port = process.env.PORT || 7171;
app.listen(port, () => console.log(`EduHotspotPortal on http://localhost:${port}`));
