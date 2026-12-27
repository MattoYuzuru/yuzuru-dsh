# Continue a Dots project in Telegram

[Русская инструкция](telegram-transfer.ru.md)

Use your private Dots Cloud bot with [projects enabled](../../dots-cloud/docs/telegram-projects.ru.md). The cloud server can keep working when your computer is off. A bot running on the computer only supports temporary discussions while Harness is running.

1. In the Dots chat, open **… → Transfer discussion → To Telegram**. Select up to six visible messages or a completed call summary. Choose **Cloud project**. You can also choose **Start a project from a note** on the first screen and write a short public summary yourself. Local assignments stay on the computer.
2. Set a one-line goal. Together with the excerpt and labels, it must fit in 2,800 characters and 6,000 bytes after escaping. Review the exact command and copy it. Leave out personal data, links, commands and secrets. Filters cannot detect every sensitive detail.
3. If Telegram is in a temporary discussion, exit it with `/carry stop`. Paste the entire `/project_from` message into your private bot chat. Keep both bracketed markers. They help detect incomplete copies but do not verify who wrote the text.
4. Review the quote, model, goal and excerpt. The plan expires after three minutes. Choose **Запустить до приёмки** to run through the final result or **С паузой перед итогом** to pause after the review. Check progress with `/project`. Stop with `/project stop`. A submitted request may incur charges.
5. Before accepting the result, open the desired page and choose **На компьютер**. Verify the preview and select **Готово для копирования**. Paste the next message into your Dots chat on the computer. Choose **Review**, verify the destination model, then select **Continue here**. Only the displayed page is included. The model receives it with your first question. Accept the project separately in Telegram.

The server keeps project materials until acceptance, cancellation or expiry after 24 hours. If delivery is uncertain, check Telegram and `/project` before retrying. Copying a result does not call the model or update the original assignment. Temporary discussions last up to 20 minutes in memory and exclude tools, chat history and Dots memory. Telegram and clipboard copies remain until you remove them separately.
