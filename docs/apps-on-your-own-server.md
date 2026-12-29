# Apps on your own server

Some apps are a program of their own, with a small server beside Deft. Deft can
show such an app inside, next to your chat and tasks. There is one so far:

- **Email**, still a preview: your inbox next to your work. How to run it stands in
  [Email's own guide](https://github.com/Maneek21/deft-email/blob/main/mail/README.md).

This is only for a Deft that you run yourself. It needs no setting on the server and
no feature flag.

## Add it

You must be an owner or admin.

1. Open **Settings → Apps** and find **Runs on your own server**. Press **Set up**.
2. Say which address the app will have. Deft proposes one next to its own, such as
   `https://email.team.example` for a Deft at `https://team.example`.
3. Type the lines that the window shows on your server. Your addresses are filled in.
4. Press **Check**. Your browser looks whether the app answers there. Deft's server
   never asks that address itself.
5. Press **Add it for everybody**. Everybody but guests now has the app in the menu.
6. Keep the key that the last step shows how to find. Without it nobody can open a
   backup of the app.

You can come back at any time to change the address or to remove the app. Removing
takes it out of everybody's menu, and nothing else: the app's server and its data
stay as they are. Every change is in the audit log, with the address before and after it.

## Which address

- It begins with `https://`. Your Deft needs https first, too:
  [VPS, domain, and HTTPS](self-hosting-vps-domain-https.md).
- It is a name next to Deft's, such as `email.team.example` beside `team.example`.
  A browser then counts both as one site, and a sign-in to the app holds inside
  Deft. Two names at a free name service, such as `one.duckdns.org` and
  `two.duckdns.org`, are two sites. The app then opens in its own window.
- It is only the address: no path, no user name, nothing after it. It is not an
  address of Deft itself, and has a name of its own: with Deft's name and another port
  the app opens in its own window.
- When Deft runs on your own computer (`http://localhost:3000`), the app can run
  there too. Type the address that it shows, such as `http://127.0.0.1:8790`. It
  opens in its own window.

## What happens when you open it

The app stands beside Deft's menu. When you go to your tasks and come back, it is as
you left it, with what you had begun to write. It closes when you sign out of Deft,
when you go to another workspace, and when somebody removes it.

Above it stands its name with its real address, so you can always see whose page it
is, and a link that opens it in its own window.

The first time, the app asks you to sign in with your Deft account, and Deft asks you
what it may do. Until you allow it, Deft tells the app only which member is looking, in which
workspace, and whether Deft is light or dark. When you sign out of Deft, it asks an
app that is open inside it to sign you out too. If you opened the app in a window of its
own, sign out there yourself.

The app can't reach into Deft's page, and can't use your camera, microphone, place or
screen there. It can lead you to a task, a page, a file, an event or the drive in
Deft, and nowhere else.

## When it does not open inside

| What you read | What to do |
|---|---|
| Nothing answers at … | Look whether the app runs, whether its name leads to your server, and whether your proxy passes it on. An app that was set up for another Deft doesn't answer here either. |
| Its address and Deft's belong to two sites | Give the app a name next to Deft's. Until then it opens in its own window. |
| This browser can't show it inside Deft | Use a newer browser. Safari can do it since 16.4. A proxy in front of Deft has to pass on the browser's `Sec-Fetch-Site` and `Sec-Fetch-Dest` headers. |
| This app is not here | Nobody added it to this workspace, it was removed, or you are a guest. |
