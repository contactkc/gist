import { Client, GatewayIntentBits, EmbedBuilder } from 'discord.js';
import { createClient } from '@supabase/supabase-js';
import { pipeline } from '@xenova/transformers';
import * as dotenv from 'dotenv';

dotenv.config();
console.log("Connecting to:", process.env.SUPABASE_URL);

// init supabase
const supabase = createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_KEY!
);

// helper function to sleep for a given number of milliseconds
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// init discord client
const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});

// global var for the AI model
let generateEmbedding: any;

// start the bot
async function main() {
    console.log("downloading/loading AI Model...");
    
    // load 384-dimension local model
    generateEmbedding = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2');
    console.log("model loaded successfully");

    client.login(process.env.DISCORD_TOKEN);
}

client.once('clientReady', () => {
    console.log(`logged in as ${client.user?.tag}! ready to index.`);
});

client.on('messageCreate', async (message) => {
    // ignore bot messages & short messages
    if (message.author.bot || message.content.length < 3) return;

    // --- HANDLE SEARCHING ---
    if (message.content.startsWith(',find ')) {
        const query = message.content.replace(',find ', '').trim();
        
        const searchingMessage = await message.reply(`🔍 searching for similar messages related to: "${query}"...`);

        try {
            // embed the search query
            const output = await generateEmbedding(query, { pooling: 'mean', normalize: true });
            const queryVector = Array.from(output.data);

            // call Supabase RPC function
            const { data: results, error } = await supabase.rpc('match_discord_messages', {
                query_embedding: queryVector,
                match_threshold: 0.40, // 40% threshold
                match_count: 10,       // top 10 results
                target_channel_id: message.channel.id.trim()
            });
            if (error) console.error("RPC Error:", error);
            console.log("Search results from DB:", results);

            if (error) throw error;

            if (!results || results.length === 0) {
                await searchingMessage.edit("no similar messages found.");
                return;
            }

            // format the results into a discord embed
            const embed = new EmbedBuilder()
                .setTitle('gist results')
                .setColor('#8c0031');

            results.forEach((row: any, i: number) => {
                const date = new Date(row.created_at).toLocaleDateString();
                const similarityScore = (row.similarity * 100).toFixed(1);
                
                embed.addFields({
                    name: `match ${i + 1} (${similarityScore}% match)`,
                    value: `**${row.author_name}** on ${date}:\n> ${row.content}`
                });
            });

            await searchingMessage.edit({ content: "found these matches:", embeds: [embed] });

        } catch (error) {
            console.error("search error:", error);
            await searchingMessage.edit("an error occurred while searching.");
        }
        return; // stop execution so we don't index the ',find' command
    }

    // -- HANDLE BACKFILLING --
    if (message.content.startsWith(',scrape ')) {
        if (message.author.id !== '1437245872525279233') {
            return message.reply("you don't have permission to run the scraper.");
        }

        const args = message.content.split(' ');
        const limitToFetch = parseInt(args[1] || "") || 100;
        
        let lastMessageId: string | undefined;
        let totalScraped = 0;
        
        const statusMessage = await message.reply(`starting scrape of up to ${limitToFetch} messages...`);

        try {
            while (totalScraped < limitToFetch) {
                // Fetch a batch of 100 messages (Discord's max per request)
                const fetchOptions: { limit: number; before?: string } = { limit: 100 };
                if (lastMessageId) fetchOptions.before = lastMessageId;

                const fetchedMessages = await message.channel.messages.fetch(fetchOptions);
                console.log(`fetched ${fetchedMessages.size} messages from discord...`);
                
                if (fetchedMessages.size === 0) {
                    console.log("no more messages to fetch");
                    break;
                }

                for (const [id, msg] of fetchedMessages) {
                    // skip bot messages, short messages, or bot commands
                    if (msg.author.bot || msg.content.length < 3 || msg.content.startsWith(',')) {
                        continue;
                    }

                    // generate the AI embedding
                    const output = await generateEmbedding(msg.content, { pooling: 'mean', normalize: true });
                    const vector = Array.from(output.data);

                    // insert into Supabase
                    const { error } = await supabase.from('discord_messages').insert({
                        message_id: msg.id,
                        channel_id: msg.channel.id,
                        guild_id: msg.guildId,
                        author_name: msg.author.username,
                        content: msg.content,
                        embedding: vector,
                        created_at: msg.createdAt
                    });

                    // ignore "duplicate key" errors if we already scraped this message
                    if (error && error.code !== '23505') {
                        console.error(`failed to insert ${msg.id}:`, error.message);
                    }
                }

                totalScraped += fetchedMessages.size;
                lastMessageId = fetchedMessages.last()?.id;
                
                await statusMessage.edit(`scraped ${totalScraped} messages so far...`);
                
                await sleep(2000); 
            }

            await statusMessage.edit(`scraping complete! processed ${totalScraped} messages.`);
        } catch (error) {
            console.error("scraping error:", error);
            await statusMessage.edit("an error occurred during scraping. Check the console.");
        }
        return; // stop execution so we don't index the ',scrape' command itself
    }

    // --- HANDLE INGESTION ---
    try {
        console.log(`indexing message ${message.content} from ${message.author.username}`);
        const output = await generateEmbedding(message.content, { pooling: 'mean', normalize: true });
        const vector = Array.from(output.data);

        const { error } = await supabase.from('discord_messages').insert({
            message_id: message.id,
            channel_id: message.channel.id,
            guild_id: message.guildId,
            author_name: message.author.username,
            content: message.content,
            embedding: vector
        });

        if (error) {
            // ignore unique constraint errors (message already indexed)
            if (error.code !== '23505') { 
                console.error("failed to insert message:", error.message);
            }
        }
    } catch (error) {
        console.error("ingestion error:", error);
    }

    // -- HANDLE CLEARING -- 
    if (message.content.startsWith(',clear')) {
        if (message.author.id !== '1437245872525279233') {
            return message.reply("you don't have permission to clear the database.");
        }

        const confirmMessage = await message.reply("deleting all indexed messages...");

        try {
            const { error } = await supabase.rpc('clear_discord_messages');

            if (error) throw error;

            await confirmMessage.edit("database cleared. all embeddings have been removed.");
        } catch (error) {
            console.error("clear error:", error);
            await confirmMessage.edit("failed to clear the database. check console.");
        }
        return;
    }
});

// start the application
main();