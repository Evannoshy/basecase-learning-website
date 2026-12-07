# BaseCase Learning

**Live Demo:** [basecase-learning-website.vercel.app](https://basecase-learning-website.vercel.app)

A Singapore-focused coding education web application built with **Next.js 14 (App Router)**, **TypeScript**, and **Tailwind CSS**. Designed around a single central configuration (`src/config/siteConfig.ts`) so courses, example projects, mentor templates, progression tracks, and FAQs can be updated without modifying UI components.

## Key Features

- **Interactive Browser Python Quiz Runner:** Simulated terminal output, step-by-step logic challenges, keyboard navigation, and instant score tracking.
- **Structured Learning Tracks:** Beginner Python and Introductory Web Development tracks with clear prerequisites, outcomes, and progression stages.
- **Accessible Trial Enquiry Workflow:** Client + API validation (`/api/enquiry`) with honest backend delivery guarding when `ENQUIRY_WEBHOOK_URL` is unconfigured.
- **WCAG AA Accessibility:** Semantic landmarks, skip-to-content link, visible focus rings, and `prefers-reduced-motion` support.

## Tech Stack

- **Framework:** Next.js 14 (App Router), React, TypeScript
- **Styling:** Tailwind CSS
- **Testing:** Vitest (`vitest.config.ts`, `tests/`)

## Local Development

```bash
npm install
npm run dev
```

Run tests:

```bash
npm test
```