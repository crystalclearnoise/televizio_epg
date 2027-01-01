# Televízio EPG

Automated Electronic Program Guide (XMLTV EPG) generator for the **Televízio** IPTV app, powered by [`iptv-org/epg`](https://github.com/iptv-org/epg) and GitHub Actions.

## How It Works

1. **Source Loading** – The workflow securely retrieves M3U playlist links stored outside the public repository in GitHub Secrets.
2. **Channel Matching** – A script scans `iptv-org/epg` sources, selects matching channels according to language and selection rules, and aligns their identifiers with the playlists.
3. **Generation & Verification** – The latest TV schedule is fetched and validated before publishing so a failed run never overwrites the previous working guide.
4. **Publishing** – The resulting compressed XMLTV file is automatically published to GitHub Pages, where the app pulls updates.

## Content Notice

This repository and its published outputs distribute program guide metadata only (channel names and TV schedules). They do not contain any live stream URLs or private M3U playlists.
