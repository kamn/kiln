// Thin wrapper: scripts/embed.ts embeds the shared runtime, the assets game and its data into its page.
console.log(JSON.stringify(await (await import("./embed")).embed("assets")));
