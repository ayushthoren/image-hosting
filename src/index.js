export default {
    async fetch(request, env, ctx) {
        try {
            // For example, the request URL my-worker.account.workers.dev/image.png
            const url = new URL(request.url); // "worker-name.account.workers.dev"
            const key = url.pathname.slice(1); // "image.png"

            // Immediate cache check for images
            const cache = caches.default;
            const cachedResponse = await cacheHandler(request, cache, key);
            if (cachedResponse) {return cachedResponse}

            // Default home page handling
            if (key === "") {return homeResponse(env, key);}

            // Admin request handling
            if (key === "admin") {return adminResponse(env, key);}
            if (key.startsWith("admin/")) {
                const adminAction = key.slice(6); // Remove "admin/" prefix
                return adminAPI(request, env, ctx, adminAction);
            }


            // Image not in cache - fetch from R2
            // Retrieve the object with key
            const object = await env.BUCKET.get(key);

            // If the object is not found, return a 404 response
            if (object === null) {return notFoundResponse(env, key)}

            // Construct the response with the object body and metadata
            const headers = new Headers();
            object.writeHttpMetadata(headers);
            headers.set("etag", object.httpEtag);

            let response = new Response(object.body, {headers});

            // Store the response in the cache, use waitUntil so you can return the response without blocking on writing to cache
            if(key !== "manifest.json") {ctx.waitUntil(cache.put(request.url, response.clone()));}

            return response;
        }
        catch (err) {
            return new Response("Internal Server Error: " + err.message, { status: 500 });
        }
    },
};

// Cache logic
async function cacheHandler(request, cache, key) {
    // Check if the object is in the cache
    let response = await cache.match(request);
    if (response) {
        console.log(`Cache hit for ${key}`);
        return response;
    }
    console.log(`Cache miss for ${key}`);
}

// Home page
async function homeResponse(env, key) {
    try {
        const homeResponse = await env.ASSETS.fetch(new Request("https://example.com/index.html"));

        return new Response(homeResponse.body, { 
            status: 200, 
            headers: {
                'Content-Type': 'text/html',
                ...Object.fromEntries(homeResponse.headers)
            }
        });
    }
    catch (err) {
        console.error("Error fetching home page:", err);
        return new Response("404 - The media you are looking for could not be found. "+err, {status: 404});
    }
}

// Admin panel
async function adminResponse(env, key) {
    try {
        const adminResponse = await env.ASSETS.fetch(new Request("https://example.com/admin.html"));

        return new Response(adminResponse.body, { 
            status: 200, 
            headers: {
                'Content-Type': 'text/html',
                ...Object.fromEntries(adminResponse.headers)
            }
        });
    }
    catch (err) {
        console.error("Error fetching admin page:", err);
        return new Response("404 - The media you are looking for could not be found. "+err, {status: 404});
    }
}
async function adminAPI(request, env, ctx, action) {
    switch (action) {
        case "upload":
            return handleFileUpload(request, env, ctx);
        default:
            // Check if it's a delete action (delete/filename)
            if (action.startsWith("delete/")) {
                const filename = decodeURIComponent(action.slice(7)); // Remove "delete/" prefix
                return handleFileDelete(request, env, ctx, filename);
            }
            return new Response("Not Found", { status: 404 });
    }
}

// Manifest management
async function updateManifest(env, filename) {
    const manifestKey = "manifest.json";
    
    try {
        // Get existing manifest or create new one
        let manifest = { images: [] };
        const existingManifest = await env.BUCKET.get(manifestKey);
        
        if (existingManifest) {
            const manifestText = await existingManifest.text();
            manifest = JSON.parse(manifestText);
        }
        
        // Add filename if not already present
        if (!manifest.images.includes(filename)) {
            manifest.images.push(filename);
            manifest.lastUpdated = new Date().toISOString();
            
            // Update manifest in bucket
            await env.BUCKET.put(manifestKey, JSON.stringify(manifest, null, 2), {
                httpMetadata: { contentType: "application/json" }
            });
        }
        
        return true;
    } catch (err) {
        console.error("Error updating manifest:", err);
        return false;
    }
}

async function removeFromManifest(env, filename) {
    const manifestKey = "manifest.json";
    
    try {
        // Get existing manifest
        const existingManifest = await env.BUCKET.get(manifestKey);
        if (!existingManifest) {
            return true; // No manifest exists, nothing to remove
        }
        
        const manifestText = await existingManifest.text();
        let manifest = JSON.parse(manifestText);
        
        // Remove filename from images array
        const originalLength = manifest.images.length;
        manifest.images = manifest.images.filter(img => img !== filename);
        
        // Only update if something was actually removed
        if (manifest.images.length !== originalLength) {
            manifest.lastUpdated = new Date().toISOString();
            
            // Update manifest in bucket
            await env.BUCKET.put(manifestKey, JSON.stringify(manifest, null, 2), {
                httpMetadata: { contentType: "application/json" }
            });
        }
        
        return true;
    } catch (err) {
        console.error("Error removing from manifest:", err);
        return false;
    }
}

async function getManifest(env) {
    try {
        const manifestObject = await env.BUCKET.get("manifest.json");
        if (!manifestObject) {
            return { images: [] };
        }
        
        const manifestText = await manifestObject.text();
        return JSON.parse(manifestText);
    } catch (err) {
        console.error("Error getting manifest:", err);
        return { images: [] };
    }
}

// R2 bucket handling
async function handleFileUpload(request, env, ctx) {
    if (request.method !== "PUT") {
        return new Response("Method Not Allowed", { status: 405 });
    }

    const formData = await request.formData();
    const file = formData.get("file");

    if (!file) {
        return new Response("No file uploaded", { status: 400 });
    }

    try {
        // Upload the file
        await env.BUCKET.put(file.name, file.stream());
        
        // Update manifest with new filename
        const manifestUpdated = await updateManifest(env, file.name);
        
        if (manifestUpdated) {
            return new Response("File uploaded successfully and manifest updated", { status: 200 });
        } else {
            return new Response("File uploaded but manifest update failed", { status: 200 });
        }
    } catch (err) {
        console.error("Error uploading file:", err);
        return new Response("Internal Server Error: " + err.message, { status: 500 });
    }
}

async function handleFileDelete(request, env, ctx, filename) {
    if (request.method !== "DELETE") {
        return new Response("Method Not Allowed", { status: 405 });
    }

    if (!filename || filename.trim() === "") {
        return new Response("No filename provided", { status: 400 });
    }

    try {
        // Check if file exists
        const existingFile = await env.BUCKET.get(filename);
        if (!existingFile) {
            return new Response("File not found", { status: 404 });
        }

        // Delete the file from R2
        await env.BUCKET.delete(filename);
        
        // Remove from manifest
        const manifestUpdated = await removeFromManifest(env, filename);
        
        if (manifestUpdated) {
            return new Response("File deleted successfully and manifest updated", { status: 200 });
        } else {
            return new Response("File deleted but manifest update failed", { status: 200 });
        }
    } catch (err) {
        console.error("Error deleting file:", err);
        return new Response("Internal Server Error: " + err.message, { status: 500 });
    }
}

// 404 object not found
async function notFoundResponse(env, key) {
    try {
        console.log(`Object not found: ${key}`);

        // Placeholder domain necessary for proper request formatting
        const notFoundResponse = await env.ASSETS.fetch(new Request("https://example.example/404.html"));

        return new Response(notFoundResponse.body, { 
            status: 404, 
            headers: {
                'Content-Type': 'text/html',
                ...Object.fromEntries(notFoundResponse.headers)
            }
        });
    }
    catch (err) {
        console.error("Error fetching 404 page:", err);
        return new Response("404 - The media you are looking for could not be found. "+err, {status: 404});
    }
}
