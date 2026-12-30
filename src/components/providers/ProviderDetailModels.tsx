import {
  CheckCircleIcon,
  DownloadIcon,
  FlaskConicalIcon,
  LayersIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  XCircleIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { AddModelDialog } from "@/components/providers/AddModelDialog";
import { EditModelLimitsDialog } from "@/components/providers/EditModelLimitsDialog";
import { FetchModelsDialog } from "@/components/providers/FetchModelsDialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import type { TestStatusValue } from "@/hooks/useProviderDetail";
import { formatContextLabel } from "@/lib/model-format";
import { cn } from "@/lib/utils";
import type {
  ModelCandidate,
  Provider,
  ProviderAccount,
  ProviderModel,
} from "@/types/provider";

type ModelFilter = "all" | "enabled" | "disabled";

interface ProviderDetailModelsProps {
  provider: Provider;
  models: ProviderModel[];
  accounts: ProviderAccount[];
  testingModelId: string | null;
  modelTestStatus: Record<string, TestStatusValue>;
  onToggleModel: (model: ProviderModel) => void;
  onAddModel: (input: {
    modelId: string;
    modelName: string;
    contextLength?: number | null;
    maxOutputTokens?: number | null;
  }) => Promise<boolean> | boolean;
  onUpdateModelLimits: (
    model: ProviderModel,
    limits: { contextLength?: number | null; maxOutputTokens?: number | null },
  ) => Promise<boolean> | boolean;
  onDeleteModel: (modelId: string) => void;
  onTestModel: (model: ProviderModel, accountId: string) => void;
  onFetchModels?: () => void;
  fetchingModels?: boolean;
  modelCandidates?: ModelCandidate[] | null;
  fetchDialogOpen?: boolean;
  importingModels?: boolean;
  onImportModels?: (selected: ModelCandidate[]) => void;
  onCloseFetchDialog?: () => void;
}

export function ProviderDetailModels({
  provider,
  models,
  accounts,
  testingModelId,
  modelTestStatus,
  onToggleModel,
  onAddModel,
  onUpdateModelLimits,
  onDeleteModel,
  onTestModel,
  onFetchModels,
  fetchingModels = false,
  modelCandidates = null,
  fetchDialogOpen = false,
  importingModels = false,
  onImportModels,
  onCloseFetchDialog,
}: ProviderDetailModelsProps) {
  const [isAddModelOpen, setIsAddModelOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<ProviderModel | null>(null);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ModelFilter>("all");

  const enabledCount = models.filter((m) => m.enabled).length;
  const canFetchModels =
    provider.transport === "openai" ||
    provider.transport === "mimo" ||
    provider.transport === "qoder" ||
    provider.transport === "command-code";
  const hasConnection = accounts.length > 0;

  /**
   * Enabled models first, then disabled. Within each group, newest first
   * (by `createdAt`) so a model just added or fetched surfaces immediately
   * instead of getting buried alphabetically.
   */
  const visibleModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models
      .filter((model) => {
        if (filter === "enabled" && !model.enabled) return false;
        if (filter === "disabled" && model.enabled) return false;
        if (!q) return true;
        return (
          model.modelId.toLowerCase().includes(q) ||
          model.modelName.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
        return (
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );
      });
  }, [models, filter, query]);

  function handleTestModel(model: ProviderModel) {
    const firstAccount = accounts[0];
    if (!firstAccount) return;
    onTestModel(model, firstAccount.id);
  }

  return (
    <Card className="gap-0 overflow-hidden py-0">
      <CardHeader className="gap-1 border-b border-border/60 bg-muted/20 px-5 py-4">
        <CardTitle className="flex items-center gap-2 text-base">
          Models
          <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-xs font-normal tabular-nums text-muted-foreground">
            {models.length}
          </span>
        </CardTitle>
        <CardDescription>
          {models.length === 0
            ? "Register the models this provider should expose."
            : `${enabledCount} of ${models.length} routable right now.`}
        </CardDescription>
        <CardAction className="flex flex-wrap items-center gap-2">
          {canFetchModels && onFetchModels ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void onFetchModels()}
              disabled={fetchingModels}
            >
              {fetchingModels ? (
                <Spinner data-icon="inline-start" />
              ) : (
                <DownloadIcon data-icon="inline-start" />
              )}
              {fetchingModels ? "Fetching" : "Fetch from provider"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setIsAddModelOpen(true)}
          >
            <PlusIcon data-icon="inline-start" />
            Add manually
          </Button>
        </CardAction>
      </CardHeader>

      {models.length === 0 ? (
        <CardContent className="px-5 py-4">
          <Empty className="gap-4 border border-dashed bg-muted/10 p-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <LayersIcon />
              </EmptyMedia>
              <EmptyTitle className="text-base">
                No models registered
              </EmptyTitle>
              <EmptyDescription>
                {canFetchModels
                  ? "Fetch the provider catalog or add a model ID by hand."
                  : "Add a model ID by hand to expose it through this provider."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </CardContent>
      ) : (
        <>
          <div className="flex flex-col gap-2 border-b border-border/60 px-5 py-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative sm:max-w-64 sm:flex-1">
              <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                type="search"
                placeholder="Search models"
                aria-label="Search models"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="pl-8 text-sm"
              />
            </div>
            <Tabs
              value={filter}
              onValueChange={(value) => setFilter(value as ModelFilter)}
            >
              <TabsList>
                <TabsTrigger value="all" className="gap-1.5 text-xs">
                  All
                  <span className="font-mono tabular-nums opacity-70">
                    {models.length}
                  </span>
                </TabsTrigger>
                <TabsTrigger value="enabled" className="gap-1.5 text-xs">
                  On
                  <span className="font-mono tabular-nums opacity-70">
                    {enabledCount}
                  </span>
                </TabsTrigger>
                <TabsTrigger value="disabled" className="gap-1.5 text-xs">
                  Off
                  <span className="font-mono tabular-nums opacity-70">
                    {models.length - enabledCount}
                  </span>
                </TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {visibleModels.length === 0 ? (
            <CardContent className="px-5 py-4">
              <p className="rounded-lg border border-dashed bg-muted/10 px-4 py-8 text-center text-sm text-muted-foreground">
                {query.trim()
                  ? `No models match “${query.trim()}”.`
                  : filter === "enabled"
                    ? "No models are enabled yet."
                    : "Every model is enabled."}
              </p>
            </CardContent>
          ) : (
            <TooltipProvider delayDuration={200}>
              <ul className="scrollbar-subtle flex max-h-[34rem] flex-col divide-y divide-border/60 overflow-y-auto">
                {visibleModels.map((model) => {
                  const routeId = `${provider.prefix}/${model.modelId}`;
                  const isTesting = testingModelId === model.id;
                  const testStatus = modelTestStatus[model.id];

                  return (
                    <li
                      key={model.id}
                      className={cn(
                        "group relative flex items-center gap-3 py-2.5 pl-5 pr-3 transition-colors",
                        "before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:transition-colors",
                        model.enabled
                          ? "before:bg-success/80 hover:bg-success/[0.04] dark:before:shadow-[0_0_8px] dark:before:shadow-success/60"
                          : "bg-muted/30 before:bg-transparent hover:bg-muted/50",
                      )}
                    >
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <label
                            htmlFor={`model-toggle-${model.id}`}
                            className={cn(
                              "flex shrink-0 cursor-pointer select-none items-center gap-2 rounded-md border px-2 py-1.5 transition-colors",
                              model.enabled
                                ? "border-success/40 bg-success/10 hover:bg-success/15"
                                : "border-border bg-muted/60 hover:bg-muted",
                            )}
                          >
                            <Switch
                              id={`model-toggle-${model.id}`}
                              checked={model.enabled}
                              onCheckedChange={() => onToggleModel(model)}
                              aria-label={`${model.enabled ? "Disable" : "Enable"} ${model.modelName}`}
                              className="data-[state=checked]:border-success data-[state=checked]:bg-success"
                            />
                            <span
                              aria-hidden
                              className={cn(
                                "w-6 font-mono text-[11px] font-semibold tracking-wide",
                                model.enabled
                                  ? "text-success"
                                  : "text-muted-foreground",
                              )}
                            >
                              {model.enabled ? "ON" : "OFF"}
                            </span>
                          </label>
                        </TooltipTrigger>
                        <TooltipContent>
                          {model.enabled
                            ? "Routable — click to stop routing this model"
                            : "Not routable — click to start routing this model"}
                        </TooltipContent>
                      </Tooltip>

                      <div className="min-w-0 flex-1">
                        <p
                          className={cn(
                            "truncate text-sm font-medium",
                            !model.enabled && "text-muted-foreground",
                          )}
                        >
                          {model.modelName}
                        </p>
                        <div className="flex min-w-0 items-center gap-1">
                          <p
                            className="truncate font-mono text-xs text-muted-foreground"
                            title={routeId}
                          >
                            {routeId}
                          </p>
                          <CopyButton
                            value={routeId}
                            label="model ID"
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                          />
                        </div>
                      </div>

                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => setEditingModel(model)}
                            className="hidden shrink-0 rounded-full sm:inline-flex focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                          >
                            <Badge
                              variant="outline"
                              className={cn(
                                "cursor-pointer font-mono text-[11px] font-normal tabular-nums transition-colors hover:border-ring hover:bg-accent",
                                model.contextLength
                                  ? "text-muted-foreground"
                                  : "border-dashed text-muted-foreground/70",
                              )}
                            >
                              {model.contextLength ? (
                                formatContextLabel(model.contextLength)
                              ) : (
                                <>
                                  <SlidersHorizontalIcon className="size-3" />
                                  Set context
                                </>
                              )}
                            </Badge>
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          {model.contextLength
                            ? "Click to edit token limits"
                            : "No context window stored — click to set one"}
                        </TooltipContent>
                      </Tooltip>

                      <div className="flex shrink-0 items-center gap-1">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => handleTestModel(model)}
                              disabled={isTesting || !hasConnection}
                            >
                              {isTesting ? (
                                <Spinner className="size-4" />
                              ) : testStatus?.status === "ok" ? (
                                <CheckCircleIcon className="size-4 text-success" />
                              ) : testStatus?.status === "error" ? (
                                <XCircleIcon className="size-4 text-destructive" />
                              ) : (
                                <FlaskConicalIcon className="size-4" />
                              )}
                              <span className="sr-only">
                                Test {model.modelName}
                              </span>
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {!hasConnection
                              ? "Add a connection first"
                              : testStatus?.status === "ok"
                                ? "Last test succeeded"
                                : testStatus?.status === "error"
                                  ? (testStatus.message ?? "Last test failed")
                                  : "Send a probe request to this model"}
                          </TooltipContent>
                        </Tooltip>

                        <AlertDialog>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <AlertDialogTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-sm"
                                  className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                                >
                                  <Trash2Icon className="size-4" />
                                  <span className="sr-only">
                                    Delete {model.modelName}
                                  </span>
                                </Button>
                              </AlertDialogTrigger>
                            </TooltipTrigger>
                            <TooltipContent>Delete model</TooltipContent>
                          </Tooltip>
                          <AlertDialogContent>
                            <AlertDialogHeader>
                              <AlertDialogTitle>
                                Delete {model.modelName}?
                              </AlertDialogTitle>
                              <AlertDialogDescription>
                                Requests to{" "}
                                <code className="font-mono">{routeId}</code>{" "}
                                will stop resolving. You can add it back later.
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>Keep it</AlertDialogCancel>
                              <AlertDialogAction
                                variant="destructive"
                                onClick={() => onDeleteModel(model.id)}
                              >
                                Delete model
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {visibleModels.length !== models.length ? (
                <div className="border-t border-border/60 bg-muted/20 px-5 py-2">
                  <p className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {visibleModels.length} of {models.length} shown
                  </p>
                </div>
              ) : null}
            </TooltipProvider>
          )}
        </>
      )}

      <AddModelDialog
        open={isAddModelOpen}
        onOpenChange={setIsAddModelOpen}
        provider={provider}
        onAddModel={onAddModel}
      />

      <EditModelLimitsDialog
        model={editingModel}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setEditingModel(null);
        }}
        routeId={
          editingModel ? `${provider.prefix}/${editingModel.modelId}` : ""
        }
        onSave={onUpdateModelLimits}
      />

      {canFetchModels &&
      onFetchModels &&
      onImportModels &&
      onCloseFetchDialog ? (
        <FetchModelsDialog
          open={fetchDialogOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) onCloseFetchDialog();
          }}
          provider={provider}
          candidates={modelCandidates ?? []}
          importing={importingModels}
          onImport={(selected) => void onImportModels(selected)}
        />
      ) : null}
    </Card>
  );
}
