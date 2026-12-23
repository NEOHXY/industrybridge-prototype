# IndustryBridge prototype

Clickable single-page prototype of IndustryBridge, an AI-powered challenge-management LMS for students and organizers.

The app is `index.html`. There is no build step.

## Where it runs

GitHub Pages publishes the `main` branch at https://neohxy.github.io/industrybridge-prototype/. A merge into `main` updates the site.

To run it on your own computer, serve the folder with `python3 -m http.server 8099` and open http://127.0.0.1:8099/.

## AI (Program plan and poster)

Pages never call an AI provider directly. AI work (program plans, poster style and artwork, Bridge Match agents) runs on the server through the LLM router and the agents (PLAN.md, M22). Until those are live, the organiser studio uses its built-in templates and Bridge Match uses its prepared answers.

Never put an API key in a page or in this repo.
