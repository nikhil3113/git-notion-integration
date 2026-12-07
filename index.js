const express = require("express");
const { Client } = require("@notionhq/client");
const { google } = require("googleapis");

require("dotenv").config();

const app = express();

// ── In-memory commit SHA cache ──
let knownSHAs = new Set();
let cacheLoaded = false;

if (!process.env.NOTION_API_KEY || !process.env.NOTION_DATABASE_ID) {
  console.error(
    "Missing required environment variables: NOTION_API_KEY and/or NOTION_DATABASE_ID",
  );
  process.exit(1);
}

const notion = new Client({
  auth: process.env.NOTION_API_KEY,
});

app.use(express.json());

app.get("/", (req, res) => {
  res.send("Webhook is running");
});

app.post("/webhook", async (req, res) => {
  const payload = req.body;
  const event = req.headers["x-github-event"];

  console.log(`Received GitHub ${event} event`);

  // Handle the initial ping event when webhook is first configured
  if (event === "ping") {
    console.log("Ping received from GitHub!");
    return res.status(200).send("Webhook configured successfully");
  }

  // Handle push events with commits
  if (event === "push") {
    if (!payload.commits || !payload.repository) {
      return res.status(400).send("Invalid payload");
    }

    try {
      const repoName = payload.repository.name;
      console.log(
        `Processing ${payload.commits.length} commits from ${repoName}`,
      );

      for (const commit of payload.commits) {
        const message = commit.message;
        const url = commit.url;
        const author = commit.author.name;

        await notion.pages.create({
          parent: {
            database_id: process.env.NOTION_DATABASE_ID,
          },
          properties: {
            Name: {
              rich_text: [
                {
                  text: { content: message },
                },
              ],
            },
            Author: {
              title: [
                {
                  text: { content: author },
                },
              ],
            },
            Repository: {
              rich_text: [
                {
                  text: { content: repoName },
                },
              ],
            },
            URL: {
              url: url,
            },
            Commit_Date: {
              date: {
                start: new Date(commit.timestamp).toISOString(),
              },
            },
          },
        });
      }
      res.status(200).send("Commits sent to Notion");
    } catch (error) {
      console.error("Error processing webhook:", error);
      return res.status(500).send("Internal Server Error");
    }
  } else {
    // Other event types that we're not handling
    return res.status(200).send("Event received but not processed");
  }
});

app.post("/github-to-sheets", async (req, res) => {
  try {
    const event = req.headers["x-github-event"];
    if (event === "ping") {
      console.log("Ping received from GitHub!");
      return res.status(200).send("Webhook configured successfully");
    }

    let parsedCredentials;
    try {
      if (
        typeof process.env.GOOGLE_APPLICATION_CREDENTIALS === "string" &&
        process.env.GOOGLE_APPLICATION_CREDENTIALS.trim().startsWith("{")
      ) {
        parsedCredentials = JSON.parse(
          process.env.GOOGLE_APPLICATION_CREDENTIALS,
        );
      }
    } catch (parseError) {
      console.error("Error parsing credentials JSON:", parseError);
      return res.status(500).send("Failed to parse credentials");
    }

    const auth = new google.auth.GoogleAuth({
      credentials: parsedCredentials,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });

    const client = await auth.getClient();
    const sheets = google.sheets({ version: "v4", auth: client });

    const spreadsheetId = process.env.GOOGLE_SHEET_ID;

    const payload = req.body;

    if (event === "push") {
      if (!payload.commits || !payload.repository) {
        return res.status(400).send("Invalid payload");
      }
      const repoName = payload.repository.name;
      console.log(
        `Processing ${payload.commits.length} commits from ${repoName}`,
      );
      const branchName = payload.ref
        ? payload.ref.replace("refs/heads/", "")
        : "unknown";
      console.log(
        `Processing ${payload.commits.length} commits from ${repoName} on branch ${branchName}`,
      );

      if (!cacheLoaded) {
        try {
          const shaResponse = await sheets.spreadsheets.values.get({
            spreadsheetId,
            range: "Nikhil!F2:F",
          });
          (shaResponse.data.values || []).forEach((row) => {
            if (row[0]) knownSHAs.add(row[0].trim());
          });
          cacheLoaded = true;
          console.log(`Loaded ${knownSHAs.size} known SHAs from Google Sheets`);
        } catch (error) {
          console.error("Error loading known SHAs from Google Sheets:", error);
        }
      }

      const seenInPayload = new Set();

      const newRows = payload.commits
        .filter((commit) => {
          const sha = commit.id;
          const authorName = commit.author?.name?.toLowerCase() || "";
          const message = commit.message.toLowerCase();

          // Check cache and intra-payload set
          if (knownSHAs.has(sha) || seenInPayload.has(sha)) {
            console.log(`Duplicate skipped (SHA: ${sha})`);
            return false;
          }

          if (!authorName.includes("nikhil")) {
            console.log(
              `exiting cause author name is not Nikhil it is ${authorName}`,
            );
            return false;
          }

          if (
            message.startsWith("merge pull request") ||
            message.startsWith("merge branch")
          ) {
            console.log("Exiting cause it is a merge pull request");
            return false;
          }

          if (
            branchName === "main" ||
            branchName === "develop" ||
            branchName.startsWith("refs/tags/")
          ) {
            console.log("Exiting cause it is main branch", branchName);
            return false;
          }

          seenInPayload.add(sha);
          return true;
        })
        .map((commit) => {
          const message = commit.message.replace(
            "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
            "",
          );

          // Determine type based on commit message content
          let type = "Frontend"; // Default
          if (message.toLowerCase().includes("backend")) {
            type = "Backend";
          } else if (message.toLowerCase().includes("database")) {
            type = "Database";
          } else if (message.toLowerCase().includes("documentation")) {
            type = "Documentation";
          } else if (message.toLowerCase().includes("api")) {
            type = "API";
          }

          return [
            message,
            type,
            `Commit by ${commit.author.name}`,
            new Date(commit.timestamp).toISOString().split("T")[0],
            branchName,
            commit.id, // SHA for tracking duplicates
          ];
        });

      if (newRows.length === 0) {
        console.log("No eligible commits to add");
        return res.status(200).send("No eligible commits");
      }

      const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId });
      const sheet = spreadsheet.data.sheets.find(
        (s) => s.properties.title === "Nikhil",
      );
      if (!sheet) {
        console.error("Sheet 'Nikhil' not found");
        return res.status(400).send("Sheet 'Nikhil' not found");
      }
      const sheetId = sheet.properties.sheetId;

      // Insert empty rows after the header (starting at row 2)
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        resource: {
          requests: [
            {
              insertDimension: {
                range: {
                  sheetId,
                  dimension: "ROWS",
                  startIndex: 1,
                  endIndex: 1 + newRows.length,
                },
              },
            },
          ],
        },
      });

      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: "Nikhil!A2:F",
        valueInputOption: "USER_ENTERED",
        resource: { values: newRows },
      });

      for (const row of newRows) {
        knownSHAs.add(row[5]); // SHA is at index 5
      }

      res.status(200).send("Commits sent to Google Sheets");
    } else {
      // Other event types that we're not handling
      return res.status(200).send("Event received but not processed");
    }
  } catch (error) {
    console.error("Error processing webhook:", error);
    return res.status(500).send("Internal Server Error");
  }
});

app.post("/reload-cache", (req, res) => {
  cacheLoaded = false;
  knownSHAs = new Set();
  res.send("Cache will reload on next webhook call");
});

const port = process.env.PORT || 3005;
app.listen(port, () => {
  console.log(`Server is running on port ${port}`);
});
