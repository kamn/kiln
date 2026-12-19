// Thin wrapper: scripts/embed.ts embeds the shared runtime, the audio game and its data into its page.
console.log(JSON.stringify(await (await import("./embed")).embed("audio")));
