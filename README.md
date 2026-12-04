# Geopic for OneDrive

**Geopic** is a fast way to browse your OneDrive photo and video collection through space and time.
View your vacation photos on an interactive world map. Zoom in to photos from home when your kids
were young. It's free.
* Use it now: https://geopic.glopal.net/
* Video demo: https://youtu.be/s5_HOz0dX84

![Geopic Preview](preview.jpg)

## How it works

*Your photos remain private!* Everything remains on your own personal OneDrive. All Geopics does is
read your Photos folder from OneDrive, store its index from OneDrive for faster viewing.
The photos never go anywhere else other than your personal OneDrive and your web browser.

**Relive your travels**. Click anywhere on the world map to see photos you took there. Zoom into
your hometown, that beach in Hawaii, or the city you visited last summer. You can also right-click to zoom out.

**Slideshow mode**. Click on an image to enlarge it. While looking at photos/videos, there's
also a full-screen button at the bottom right, and left/right buttons to either side.
Click again (or press Escape) to dismiss and go back to the map.

**Search your collection**. Search for "Person" to find family photos, "Flower" for garden shots,
"2024" to see last year's adventures, ".mov" (iPhone) or ".mp4" (Android) to find your videos,
"London" to zoom the map there. Search works on photo tags, folder names, filenames, and places.

**Find specific memories**. Use the timeline at the top left to jump to "that amazing week in Italy"
or "when my kids were toddlers". Drag to select date-ranges. You can also zoom in to narrow it down.

*Geopic is still work in progress*. It sometimes feels a bit janky when you click or zoom and it doesn't do what you think it was going to do. I'm working on that...

## Troubleshooting

*How do I get started with OneDrive?* Back up all your phone's photos with the app: [Download on the App Store](https://apps.apple.com/us/app/microsoft-onedrive/id477537958) for iOS, or [Get it on Google Play](https://play.google.com/store/apps/details?id=com.microsoft.skydrive&hl=en_US) for Android. Under Settings, turn on "Camera Backup" to upload all existing photos and automatically upload new ones. Most users will need a paid plan to get more OneDrive storage, but their [subscription plans](https://www.microsoft.com/en-us/microsoft-365/onedrive/compare-onedrive-plans) are better value for money than iCloud or Google Photos.

*Missing old photos?* Geopic only shows photos that have time and location geotags. I used to
use a digital camera until 2016 so none of my old photos have geotags and they don't show up here;
only the new ones I took with my iPhone since then. I've been gradually adding tags
to old photos with the free [GeoTag](https://apps.apple.com/us/app/geotag/id1465180184) app for Mac.

*Missing recent photos?* Make sure the OneDrive app on your phone has "Camera Backup" turned on,
and is working. Sometimes it turns off by itself, for example when you upgrade your phone's version.

*Keyword searches not working?* Keyword filters are only based on a photo's folder name, filename,
and the AI-powered tags that OneDrive itself applied to them (and it only has a few fairly generic
tags like Person, Fashion, Flower, Restaurant). If you search for a family member name like "Fred"
that won't work because OneDrive doesn't use personal information in its tags.
You can see what tags OneDrive chose for a photo when you enlarge it.
When you type in a placename like "Paris" that doesn't work by keyword filters; instead it zooms
the map to that place.

*Why do photos look blurry?* To keep things fast, Geopics shows at most an 800x600 pixel version of your photos. To get full resolution, click the "Open in OneDrive" link.

*Stuck/error while indexing?* Building an index is demanding! It needs to read every single photo from
your OneDrive! Sometimes you'll see "throttling" when Microsoft's OneDrive servers have rate-limited
you. That's normal, and Geopic will keep trying until they're free.
Sometimes the servers will just randomly stalll or flake out and you might see no progress for ten
minutes, or an error message. Try refreshing and try again: it will pick up where it left off.
If that doesn't work then logout ⏏, reload the page, and try again.
If you keep getting an error message every single time, please create an issue here on github.
You should copy+paste the exact error text that it produced.

*Doesn't work on mobile?* Sorry, Geopic has only been designed for desktop, and has only been tested on
Chrome. Mobile support is work in progress.

*Google Photos, or iCloud?* Geopic is only for OneDrive.
If you're paying for iCloud then you can already use the Photos > Collections > Map on your iPhone/iPad
(and I hope you don't mind 50gb of your phone used for "optimized storage" for your 500gb iCloud
collection...) If you're paying for Google Photos then you can already use Photos > Your Map on your
Android device. As far as I'm aware, neither offer the same filtering ability as Geopic.

## Contributing and self-hosting

This is a hobby project. I made it just because I needed a better way to view my photo archive.
I hope you enjoy using it, or enhancing it, or taking the code and hosting it on your own website.
And if the OneDrive folks over at Microsoft decide to incorporate this kind of thing, please do!

1. `npm install` first time
2. Copy `config.example.ts` to `config.ts` and fill in your own keys (see below). `config.ts` is gitignored.
3. `npx tsc` or `npx tsc --watch` to typecheck+build
4. View index.html in its intended final domain, in a web-browser...

Geopic is only functional in the domain its keys are registered for. The keys used by https://geopic.glopal.net/ only
work there, so if you are forking for your own domain, you'll need to get your own and put them in `config.ts`:
* **OneDrive integration** (`CLIENT_ID`). Register an application in the [Microsoft Azure Portal](https://portal.azure.com/) under your web domain. The CLIENT_ID is tied specifically to that domain: when it does OAuth2 redirection, OneDrive checks CLIENT_ID, looks up its internal database of how the app is registered, and only allows authentication redirects to its registered redirect URI. Geopic asks for the delegated permissions `Files.Read`, `Files.ReadWrite.AppFolder` and `offline_access`.
* **Google Maps integration** (`GOOGLE_MAPS_KEY`). Register for Google Maps in the [Google Cloud Console](https://console.cloud.google.com/), enable the Maps JavaScript API and Places API (New), and get a key. Restrict the key so it only allows requests from your domain.
* **Google Analytics** (`GA_MEASUREMENT_ID`, optional). A GA4 measurement ID (`G-...`), or `''` to turn analytics off.

**Hosting on Vercel.** `vercel.json` already runs `npm run build`, which generates `config.ts` from the environment
variables `CLIENT_ID`, `GOOGLE_MAPS_KEY` and the optional `GA_MEASUREMENT_ID` (see `scripts/generate-config.js`).
Set them in Project Settings > Environment Variables; Vercel then deploys each push to your production branch.
Changing a variable only takes effect after a redeploy.

**Controlling Google Maps costs.** On a paid Google Cloud account, usage beyond the free monthly allowance is
charged to your card. Do all of the following in the project that owns your key:
* **Restrict the key** (APIs & Services > Credentials). Set both Application restrictions > Websites (your domain,
  e.g. `https://geopic.glopal.net/*`) and API restrictions (Maps JavaScript API and Places API (New)). The key is
  visible to anyone who views the site, and a script can fake the website it comes from, so also set quotas.
* **Set daily quotas** (Google Maps Platform > Quotas) to 322 on each of these "per day" rows (names may differ
  slightly):

  | API | Quota | Used when | Free per month |
  |---|---|---|---|
  | Maps JavaScript API | Map loads | the page loads the map | 10,000 |
  | Places API (New) | AutocompletePlacesRequest | typing in the filter box (even for keyword filtering) | 10,000 |
  | Places API (New) | GetPlaceRequest | picking a place suggestion | 10,000 |

  322 × 31 = 9,982, which stays within each allowance. Once a quota is used up, that feature stops working for all
  visitors until midnight Pacific time. The allowances are shared by all projects on the same billing account, so
  lower the quotas if other projects use the same items. These quotas don't cover other APIs or methods.
* **Add a budget alert** (Billing > Budgets & alerts), e.g. a monthly budget of 1 in your billing currency, with
  promotional credits unchecked. It only sends email and does not stop charges.

Allowances and prices can change; check [Google Maps Platform pricing](https://developers.google.com/maps/billing-and-pricing/pricing).

I made a funny observation. The OneDrive thumbnail urls are 1.8k long. The small thumbnail content itself
when encoded as a data-url is just 2.0k long. So it'd be better for OneDrive to serve them as data!