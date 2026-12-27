# What only a Huawei phone can answer

`HuaweiDrive` is written from Huawei's guide and the libraries' own signatures, and nobody has run it on a phone. Before
shipping it: a phone with HMS Core and a HUAWEI ID, an app registered in AppGallery Connect as the
[README](../README.md#huaweis-phones) says, and these, in the order that matters.

1. **`open()` on a phone where the app never put a file.** `files().list()` of a folder with nothing in it yet: an empty list,
   or an error? The adapter takes a 404, or a 400 with code 4009, for "there are none". Any other error means that no half is
   ever stored: `personal` would be `FAILED` for ever.
2. **A HUAWEI ID that never opened HUAWEI Drive.** Huawei's table has a 403 with code 4033, "user agreement not signed". Is
   it what comes? `personalProblem` has to be `TERMS`, and `agreement()` to give a page.
3. **A Drive with no room.** A 403 with 4039: `FULL`.
4. **The same HUAWEI ID on a second phone**, the app installed from AppGallery there: does `open()` restore the key, and how
   soon after it was stored on the first?
5. **Uninstall the app, install it again, sign in**: is the half still there?
6. **Take the app's permission back** in the HUAWEI ID's settings, or with Account Kit's `cancelAuthorization()`: Huawei says
   that the folder goes with it. On every phone?
7. **A newer Push Kit beside it** (6.13.0.302): the libraries it raises under Drive's still have every method these ask for;
   do they work together?
