import { defineConfig } from '@playwright/test';
import performance from './playwright.config';

export default defineConfig({
  ...performance,
  testMatch: 'reader-audio-renders.spec.ts',
  testIgnore: [],
});
