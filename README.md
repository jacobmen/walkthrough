# Walkthrough

[OMP](https://omp.sh/) extension for efficiently walking through a git diff, annotating it with comments, and passing those comments to an agent to fix.

## Installation

```sh
omp plugin install github:jacobmen/walkthrough
```

## Usage

In a project with unstaged changes, run `/walkthrough` in `omp`.
Press `?` for keybindings.

## Overview

The viewer displays files with changes:

![Overview](assets/overview.png)

On any line, annotate with a requested change:

![Annotate](assets/annotate.png)

You can also ask your model questions about a specific line:

![Ask](assets/ask.png)

Annotations and responses to your questions and displayed in-line with code for easy viewing:

![Result](assets/result.png)

After you're done annotating, a prompt is automatically built for the model to process:

![Prompt](assets/prompt.png)
