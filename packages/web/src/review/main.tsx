// The client review page's entry (`review.html`, served at `/r/<token>`): the page alone, with the app's fonts and theme
// tokens, and none of the app shell, session, socket or UI token.
import '@fontsource/schibsted-grotesk/400.css';
import '@fontsource/schibsted-grotesk/600.css';
import '@fontsource/schibsted-grotesk/700.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../theme.css';
import { ReviewPage } from './ReviewPage.tsx';

createRoot(document.getElementById('root')!).render(<StrictMode><ReviewPage /></StrictMode>);
