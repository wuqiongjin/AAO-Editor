import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import './app/styles/index.css'
import { installClassicScrollbarGutter } from './app/styles/scrollbarGutter'
import { installGlobalErrorHandlers } from './diagnostics/globalErrorHandlers'
import App from './App.tsx'

installGlobalErrorHandlers()
installClassicScrollbarGutter()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
