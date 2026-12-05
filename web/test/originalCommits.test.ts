import { describe, expect, it } from "vitest";
import type { AdoClient } from "../src/core/adoClient";
import { buildPlan, findOriginalCommits, originalCommit, queryPullRequests, type OriginalCommitCache } from "../src/core/promotion";
import type { GitCommitRef, GitPullRequest, GitRepository, PullRequestMatches } from "../src/core/types";

const repository: GitRepository = { id: "repo", name: "repo", webUrl: "https://dev.azure.com/org/project/_git/repo" };
const id = (name: string) => name.padEnd(40, "0");
const old = (name: string) => name.padEnd(40, "f");

function commit(name: string, parents: string[], comment = `commit ${name}`): GitCommitRef {
    return { commitId: id(name), comment, author: { name: "Dev", email: "dev@example.com", date: `2026-01-01T00:00:00Z-${name}` }, parents: parents.map(id) };
}

const withOriginal = (name: string, parents: string[], subject = `commit ${name}`) => commit(name, parents, `${subject}\n\nOriginal-Commit: ${old(name)}\n`);

function pr(pullRequestId: number, targetBranch: string, extra: Partial<GitPullRequest> = {}): GitPullRequest {
    return {
        pullRequestId,
        title: `PR ${pullRequestId}`,
        status: "completed",
        sourceRefName: `refs/heads/feature/${pullRequestId}`,
        targetRefName: `refs/heads/${targetBranch}`,
        creationDate: "2026-01-01T00:00:00Z",
        closedDate: "2026-01-02T00:00:00Z",
        createdBy: { displayName: "Dev" },
        ...extra
    };
}

function memoryCache(): OriginalCommitCache & { stored: Map<string, string> } {
    const stored = new Map<string, string>();
    return { stored, get: c => stored.get(c), set: (c, v) => void stored.set(c, v) };
}

describe("originalCommit", () => {
    it("reads the trailer, ignoring case and taking the last", () => {
        expect(originalCommit(`fix: a thing\n\nOriginal-Commit: ${old("a").toUpperCase()}`)).toBe(old("a"));
        expect(originalCommit(`fix\n\nOriginal-Commit: ${old("a")}\noriginal-commit: ${old("b")}\n`)).toBe(old("b"));
    });

    it("ignores anything that isn't a whole trailer line", () => {
        expect(originalCommit("fix: a thing")).toBeUndefined();
        expect(originalCommit(`see Original-Commit: ${old("a")}`)).toBeUndefined();
        expect(originalCommit("Original-Commit: abc123")).toBeUndefined();
    });
});

describe("findOriginalCommits", () => {
    // Azure DevOps lists a multi-line message with only its first line.
    const listed = (c: GitCommitRef): GitCommitRef => (c.comment.includes("\n") ? { ...c, comment: c.comment.split("\n")[0], commentTruncated: true } : c);

    function reader(commits: GitCommitRef[]) {
        const full = new Map(commits.map(c => [c.commitId, c.comment]));
        const reads: string[] = [];
        const client = {
            getCommit: async (_repo: string, commitId: string) => (reads.push(commitId), { commitId, comment: full.get(commitId) })
        } as unknown as AdoClient;
        return { client, reads };
    }

    it("reads every cut-off message once the oldest commit on a branch shows a trailer", async () => {
        const source = [commit("c", ["b"], "fix: no trailer\n\nwith a body"), withOriginal("b", ["a"]), withOriginal("a", [])];
        const target = [commit("t", [], "release")];
        const { client, reads } = reader([...source, ...target]);
        const cache = memoryCache();
        const branches = () => [source.map(listed), target.map(listed)];

        const first = branches();
        const originals = await findOriginalCommits(client, repository, first, () => {}, cache);
        expect(originals).toEqual(new Map([[id("a"), old("a")], [id("b"), old("b")]]));
        expect(reads.sort()).toEqual([id("a"), id("b"), id("c")]);
        // The full message replaces the cut one, so later steps don't read it again.
        expect(first[0][1]).toMatchObject({ comment: source[1].comment, commentTruncated: false });

        // The second time everything comes from the cache, including the one without a trailer.
        expect(await findOriginalCommits(client, repository, branches(), () => {}, cache)).toEqual(originals);
        expect(reads).toHaveLength(3);
    });

    it("reads only the oldest commit on each branch when it has no trailer", async () => {
        const withBody = (name: string, parents: string[]) => commit(name, parents, `${name}\n\nbody`);
        const source = [withBody("c", ["b"]), withBody("b", ["a"]), withBody("a", [])];
        const target = [withBody("u", ["t"]), withBody("t", [])];
        const { client, reads } = reader([...source, ...target]);
        const cache = memoryCache();

        expect(await findOriginalCommits(client, repository, [source.map(listed), target.map(listed)], () => {}, cache)).toEqual(new Map());
        expect(reads.sort()).toEqual([id("a"), id("t")]);

        // Once they're known to have no trailer, nothing is read.
        await findOriginalCommits(client, repository, [source.map(listed), target.map(listed)], () => {}, cache);
        expect(reads).toHaveLength(2);
    });

    it("leaves a commit whose message can't be read uncached, to try again", async () => {
        const client = {
            getCommit: async () => {
                throw new Error("500");
            }
        } as unknown as AdoClient;
        const cache = memoryCache();
        const commits = [{ ...commit("b", ["a"]), commentTruncated: true }, commit("a", [], `a

Original-Commit: ${old("a")}`)];

        expect(await findOriginalCommits(client, repository, [commits], () => {}, cache)).toEqual(new Map([[id("a"), old("a")]]));
        expect(cache.stored.size).toBe(0);
    });
});

describe("queryPullRequests", () => {
    it("looks commits with a trailer up by their original ids and keys the results by the current ones", async () => {
        const asked: string[] = [];
        const client = {
            queryPullRequestsByCommits: async (_repo: string, ids: string[]): Promise<PullRequestMatches> => {
                asked.push(...ids);
                return { byMergeCommit: new Map([[old("a"), [pr(1, "develop")]]]), byCommit: new Map([[id("b"), [pr(2, "develop")]]]) };
            }
        } as unknown as AdoClient;

        const matches = await queryPullRequests(client, repository, [commit("b", ["a"]), commit("a", [])], new Map([[id("a"), old("a")]]));
        expect(asked).toEqual([id("b"), old("a")]);
        expect([...matches.byMergeCommit.keys()]).toEqual([id("a")]);
        expect([...matches.byCommit.keys()]).toEqual([id("b")]);
    });
});

describe("buildPlan with Original-Commit trailers", () => {
    it("counts a completed pull request whose merge is on the target under its original id", () => {
        const merged = (pullRequestId: number, mergeCommit: string) => pr(pullRequestId, "main", { lastMergeCommit: { commitId: mergeCommit } });
        const source = [commit("b", ["a"]), commit("a", [])];
        const target = [commit("m", ["t"])];
        const matches = { byMergeCommit: new Map(), byCommit: new Map([[id("a"), [merged(3, old("m"))]], [id("b"), [merged(4, old("x"))]]]) };

        const plan = buildPlan("develop", "main", source, target, matches, [], [], new Map([[id("m"), old("m")]]));

        const reason = (name: string) => plan.items.flatMap(i => i.commits).find(c => c.commit.commitId === id(name))!.promotedReason;
        expect(reason("a")).toBe("in !3 into main");
        expect(reason("b")).toBeUndefined();
    });
});
